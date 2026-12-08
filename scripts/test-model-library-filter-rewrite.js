#!/usr/bin/env node
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const rootDir = path.join(__dirname, '..');

function createDomStub() {
  const createEl = (tag = 'div') => {
    const attrs = new Map();
    const listeners = new Map();
    const classes = new Set();
    const el = {
      tagName: tag.toUpperCase(),
      dataset: {},
      style: { setProperty() {} },
      hidden: false,
      value: '',
      _innerHTML: '',
      children: [],
      classList: {
        add: (...names) => names.forEach(n => classes.add(n)),
        toggle: (n, force) => {
          const on = force === undefined ? !classes.has(n) : !!force;
          if (on) classes.add(n); else classes.delete(n);
          return on;
        },
        contains: n => classes.has(n)
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: k => attrs.get(k) ?? null,
      addEventListener: (name, fn) => listeners.set(name, fn),
      removeEventListener: (name) => listeners.delete(name),
      querySelectorAll: () => [],
      querySelector: () => null,
      getBoundingClientRect: () => ({ left: 0, width: 1000, top: 0 }),
      set innerHTML(val) { this._innerHTML = String(val); },
      get innerHTML() { return this._innerHTML; }
    };
    return el;
  };
  return { createEl };
}

test('ModelLibraryFilterBar: 状态管理、Hash 恢复、视图切换与重置', () => {
  const { createEl } = createDomStub();
  const host = createEl('div');
  const changes = [];
  const viewChanges = [];
  const context = {
    window: {
      location: { hash: '#modelLibrary?provider=openai&sort=price_asc&free=1' },
      history: { replaceState: (_s, _t, next) => { context.window.location.hash = next; } },
      addEventListener() {},
      removeEventListener() {}
    },
    URLSearchParams,
    setTimeout,
    clearTimeout
  };
  context.window.window = context.window;
  const code = fs.readFileSync(path.join(rootDir, 'public/js/shared/model-library-filter-bar.js'), 'utf8');
  vm.runInNewContext(code, context);

  const bar = new context.window.ModelLibraryFilterBar({
    container: host,
    hashPrefix: '#modelLibrary',
    showViewToggle: true,
    defaults: { q: '', sort: 'default', provider: 'all', series: 'all', free: '' },
    quickChips: [{ id: 'free', key: 'free', value: '1', label: '免费模型' }],
    sortOptions: [{ value: 'default', label: '默认' }, { value: 'price_asc', label: '价格低→高' }],
    advancedFields: [
      { key: 'provider', label: '供应商', allLabel: '全部供应商' },
      { key: 'series', label: '系列', allLabel: '全部系列' }
    ],
    onChange: (s) => changes.push(s),
    onViewChange: (v) => viewChanges.push(v)
  });

  bar.mount();
  assert.equal(bar.getState().provider, 'openai');
  assert.equal(bar.getState().sort, 'price_asc');
  assert.equal(bar.getState().free, '1');
  assert.equal(bar.hasActiveFilters(), true);
  assert.equal(bar.countAdvancedActive(), 1);

  bar.setView('models', { silent: false });
  assert.deepEqual(viewChanges, ['models']);

  bar.reset();
  assert.equal(bar.hasActiveFilters(), false);
  assert.equal(bar.getState().provider, 'all');
  assert.equal(context.window.location.hash, '#modelLibrary');
  assert.equal(changes.length, 1);
  bar.destroy();
});

test('控制台筛选器: 全局搜索触发条件与新增参数构造', () => {
  const context = {
    window: { __CR_CONSOLE_PARTS: {} },
    URLSearchParams,
    t: k => k
  };
  const code = fs.readFileSync(path.join(rootDir, 'public/js/app/model-library-01-filters.js'), 'utf8');
  vm.runInNewContext(code, context);

  const app = Object.assign({
    librarySearch: '',
    libraryProviderFilter: 'all',
    librarySeriesFilter: 'all',
    libraryTestFilter: 'all',
    libraryProviderTagFilter: 'all',
    librarySort: 'default',
    libraryTeamFilter: 'all',
    libraryFormatFilter: 'all',
    libraryStarredOnly: false,
    libraryFreeOnly: false,
    libraryShowHidden: false
  }, context.window.__CR_CONSOLE_PARTS);

  // 默认态不走全局搜索
  assert.equal(app._shouldUseLibraryGlobalSearch(), false);

  // 非默认排序、星标、免费均触发全局搜索（保证跨供应商排序准确）
  app.librarySort = 'price_asc';
  assert.equal(app._shouldUseLibraryGlobalSearch(), true);

  app.librarySort = 'default';
  app.libraryFreeOnly = true;
  assert.equal(app._shouldUseLibraryGlobalSearch(), true);

  app.libraryFreeOnly = false;
  app.libraryStarredOnly = true;
  app.libraryTeamFilter = '5';
  app.libraryFormatFilter = 'anthropic';
  const qs = app._buildLibraryGlobalSearchParams(2).toString();
  const params = new URLSearchParams(qs);
  assert.equal(params.get('page'), '2');
  assert.equal(params.get('team_id'), '5');
  assert.equal(params.get('format'), 'anthropic');
  assert.equal(params.get('starred'), '1');
});

test('管理后台路由: parseQuery 与 buildLibraryQuery 支持 format 与 free 筛选', () => {
  const { parseQuery, buildLibraryQuery } = require(path.join(rootDir, 'server/routes/admin-model-library.js'));
  const opts = parseQuery({ format: 'anthropic', free: 'true', view: 'models', sort: 'price_asc' });
  assert.equal(opts.format, 'anthropic');
  assert.equal(opts.free, true);
  assert.equal(opts.view, 'models');
  const { cte, params } = buildLibraryQuery(opts);
  assert.match(cte, /LOWER\(COALESCE\(p\.format, ''\)\) = LOWER\(/);
  assert.match(cte, /COALESCE\(m\.input_price_per_1k_tokens, 0\) = 0/);
  assert.ok(params.includes('anthropic'));
});
