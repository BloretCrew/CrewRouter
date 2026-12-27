#!/usr/bin/env node
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const source = fs.readFileSync(path.join(__dirname, '../public/js/admin-model-library.js'), 'utf8');

function fixture(teamAdmin = true) {
  const nodes = new Map();
  const node = () => ({ innerHTML: '', textContent: '', hidden: false, style: {},  dataset: {}, value: '', querySelector: () => null, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, addEventListener() {}, removeEventListener() {} });
  const container = { ...node(), querySelector: selector => { if (!nodes.has(selector)) nodes.set(selector, node()); return nodes.get(selector); }, querySelectorAll: () => [], contains: () => true, dispatchEvent() {} };
  const app = { _instance: { capabilities: { teamAdmin } } };
  const calls = [];
  const listeners = new Map();
  const document = { addEventListener: (name, listener) => listeners.set(name, listener), removeEventListener: name => listeners.delete(name) };
  const context = { document, window: { location: { hash: '#adminModelLibrary/team/12' }, confirm: async message => { calls.push({ confirm: message }); return true; } }, URLSearchParams, AbortController, setTimeout, clearTimeout, CustomEvent: class {}, fetch: async (url, options) => { calls.push({ url, options }); return { ok: true, json: async () => url === '/api/admin/teams' ? [{ id: 12, name: '研发', member_count: 3, is_default: true, is_frontier: true }] : { items: [], total: 0, stats: {} } }; } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/shared/model-multiplier.js'), 'utf8'), { window: context.window });
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/admin-library-console-view.js'), 'utf8'), context);
  context.window.AdminLibraryConsoleView.shell = markup => markup;
  vm.runInNewContext(source, context);
  const lib = new context.window.AdminModelLibrary(app);
  const click = (action, data = {}) => lib.onClick({ target: { closest: () => ({ dataset: { action, ...data }, disabled: false }) } });
  return { lib, app, calls, context, container, nodes, click, listeners };
}

test('Personal/Local hides TEAM controls and never calls TEAM APIs', async () => {
  const f = fixture(false);
  f.lib.mount(f.container);
  await f.lib.load({ teamId: 12 });
  await f.click('create-team');
  await f.click('team', { team: '12' });
  await f.lib.openManager('teams', '12');
  assert.equal(f.nodes.get('.aml-scope').hidden, true);
  assert.doesNotMatch(f.container.innerHTML, /data-action="(?:create-team|manage-teams)"/);
  assert.equal(f.lib.teamId, '');
  assert.ok(f.calls.every(call => !call.url?.startsWith('/api/admin/teams')));
  await assert.rejects(f.lib.request('/api/admin/teams/12/models'), /不支持 TEAM/);
  f.lib.destroy();
});

test('mount restores hash, TEAM switch persists hash, load does not abort TEAM request', async () => {
  const f = fixture();
  f.app._parseAdminHash = () => ({ teamId: 12 });
  let hash;
  f.app._writeAdminHash = (page, options) => { hash = { page, teamId: options.teamId }; };
  let resolveTeams;
  let signal;
  f.context.fetch = async (url, options) => {
    if (url === '/api/admin/teams') { signal = options.signal; return new Promise(resolve => { resolveTeams = () => resolve({ ok: true, json: async () => [{ id: 12, name: '研发', member_count: 3, is_frontier: true }] }); }); }
    return { ok: true, json: async () => ({ items: [], total: 0, stats: {} }) };
  };
  f.lib.mount(f.container);
  assert.equal(f.lib.teamId, '12');
  await f.lib.load();
  assert.equal(signal.aborted, false);
  resolveTeams();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.lib.teams.length, 1);
  await f.click('team', { team: '13' });
  assert.deepEqual(hash, { page: 'adminModelLibrary', teamId: '13' });
  f.lib.destroy();
});

test('cards escape content and reuse console detail-card structure with admin actions', () => {
  const { lib } = fixture();
  lib.teamId = '12';
  const html = lib.card({ model_id: 'm', name: '<unsafe>', system_enabled: false, team_enabled: true, test_ok: true, test_latency_ms: 120, test_tokens_per_second: 50 });
  assert.match(html, /&lt;unsafe&gt;/);
  assert.match(html, /data-system-locked="false"/);
  assert.match(html, /edit-model/);
  assert.match(html, /system-enable/);
  assert.match(html, /trace-model/);
  assert.match(html, /uptime-model/);
  // 与控制台一致：仅测试失败显示测试徽章，成功模型不显示「测试成功」标签
  assert.doesNotMatch(html, /测试成功/);
  assert.doesNotMatch(html, /ml-model-test-badge pass/);
  assert.match(lib.card({ model_id: 'm', test_ok: false }), /ml-model-test-badge fail/);
  assert.match(html, /ml-card-test-metrics/);
  assert.match(html, /ml-card-uptime/);
  assert.match(html, /ml-mult-wrap/);
  assert.match(html, /积分 \/ 百万 Token/);
  assert.match(html, /data-action="toggle-model"/);
  assert.match(lib.card({ model_id: 'm', model_multiplier: 0 }), /无限制/);
  assert.match(lib.card({ model_id: 'm', system_enabled: true, team_enabled: false }), /TEAM 未授权/);
  for (const className of ['model-library-item ml-model-detail-card', 'model-library-item-info', 'model-library-item-name', 'ml-model-item-badges', 'model-library-item-actions', 'ml-card-footer']) assert.ok(html.includes(className), `missing ${className}`);
  assert.doesNotMatch(html, /app\.selectModel|toggleLibraryStar|hideLibraryModel|bind-model/);
});

test('Blora filters and menu values dispatch without evaluating scripts', async () => {
  const { lib } = fixture();
  let loads = 0;
  lib.load = async () => { loads++; };
  lib.onSelect({ target: { matches: selector => selector === 'blora-select[data-filter]', dataset: { filter: 'test' }, value: 'pass' } });
  assert.equal(lib.filters.test, 'pass');
  assert.equal(loads, 1);
  let action;
  lib.onClick = event => { action = event.target.closest().dataset; };
  const target = { matches: selector => selector === 'blora-dropdown' };
  lib.onSelect({ target, detail: { value: 'admin-library:' + encodeURIComponent(JSON.stringify(['test-model', 'model<&'])) } });
  assert.equal(action.action, 'test-model');
  assert.equal(action.id, 'model<&');
});

test('single PUT, batch POST, cleared_keys, cancellation and one notification refresh', async () => {
  const f = fixture();
  f.lib.teamId = '12';
  f.lib.teams = [{ id: 12, name: '研发' }];
  f.lib.groups.set('p', { items: [{ model_id: 'm', system_enabled: true }] });
  let request;
  let loads = 0;
  f.lib.request = async (url, options) => { request = { url, ...options }; return { updated: 1, cleared_keys: 2 }; };
  f.lib.load = async () => { loads++; };
  f.lib.notice = message => { f.message = message; };
  f.app._notifyModelsCatalogChanged = () => f.lib.catalogChanged();
  await f.lib.setEnabled(['m'], false, true);
  assert.equal(request.method, 'PUT');
  assert.equal(request.url, '/api/admin/teams/12/models/m');
  assert.match(f.message, /清理 2 个 Key 绑定/);
  assert.equal(loads, 1);
  assert.match(f.calls[0].confirm, /研发/);
  await f.lib.setEnabled(['m', 'n'], true);
  assert.equal(request.url, '/api/admin/teams/12/models/batch');
  assert.deepEqual(JSON.parse(request.body), { modelIds: ['m', 'n'], enabled: true });
  f.lib.teamId = '';
  await f.lib.setEnabled(['m'], true, true);
  assert.equal(request.url, '/api/admin/models/batch-update');
  assert.deepEqual(JSON.parse(request.body), { ids: ['m'], enabled: true });
  request = null;
  f.context.window.confirm = async () => false;
  await f.lib.setEnabled(['m'], false, true);
  assert.equal(request, null);
});

test('TEAM disabled system model cannot call authorization endpoint', async () => {
  const { lib } = fixture();
  lib.teamId = '12';
  lib.groups.set('p', { items: [{ model_id: 'm', system_enabled: false }] });
  lib.request = async () => { throw new Error('must not request'); };
  lib.notice = () => {};
  await lib.setEnabled(['m'], true, true);
});

test('TEAM can revoke existing authorization while the system model is disabled', async () => {
  const { lib } = fixture();
  lib.teamId = '12';
  lib.groups.set('p', { items: [{ model_id: 'm', system_enabled: false, team_enabled: true }] });
  let write;
  lib.request = async (url, options) => { write = { url, body: JSON.parse(options.body) }; return { cleared_keys: 1 }; };
  lib.load = async () => {};
  lib.notice = () => {};
  await lib.setEnabled(['m'], false, true);
  assert.equal(write.url, '/api/admin/teams/12/models/m');
  assert.deepEqual(write.body, { enabled: false });
});

test('batch ranges collect all server pages and provider range clears filters', async () => {
  const { lib } = fixture();
  lib.teamId = '12';
  lib.filters.q = 'gpt';
  lib.filters.series = 'GPT';
  const queries = [];
  lib.request = async url => {
    const query = new URL(url, 'http://test').searchParams;
    queries.push(query);
    return { items: [{ model_id: `m${query.get('page')}` }], total: 3, limit: 1 };
  };
  assert.deepEqual(Array.from(await lib.collectModelIds()), ['m1', 'm2', 'm3']);
  assert.equal(queries.length, 3);
  assert.equal(queries[0].get('q'), 'gpt');
  queries.length = 0;
  await lib.collectModelIds('p');
  assert.equal(queries[0].get('provider'), 'p');
  assert.equal(queries[0].get('q'), null);
  assert.equal(queries[0].get('teamId'), '12');
  lib.request = async () => { lib.filters.q = 'changed'; return { items: [], total: 0 }; };
  await assert.rejects(lib.collectModelIds(), /范围已变更/);
});

test('concurrent catalog notifications coalesce into one load', async () => {
  const { lib } = fixture();
  let resolve;
  let loads = 0;
  lib.load = () => { loads++; return new Promise(done => { resolve = done; }); };
  const first = lib.catalogChanged();
  const second = lib.catalogChanged();
  assert.equal(loads, 1);
  resolve();
  await Promise.all([first, second]);
});

test('header, provider directory stack and provider menu preserve console structure', async () => {
  const f = fixture();
  f.lib.mount(f.container);
  assert.match(f.container.innerHTML, /data-action="add-provider"/);
  assert.match(f.container.innerHTML, /data-action="manage-providers"/);
  assert.match(f.container.innerHTML, /data-action="create-team"/);
  assert.match(f.container.innerHTML, /model-library-header/);
  f.lib.teamId = '12';
  f.lib.providers = [{ id: 'p', name: '供应商', model_count: 0, team_enabled_count: 2 }];
  f.lib.total = 1;
  f.lib.renderDirectory();
  const html = f.nodes.get('.aml-directory').innerHTML;
  assert.match(html, /aml-directory-providers/);
  assert.match(html, /model-library-provider/);
  assert.match(html, /model-library-provider-header/);
  assert.match(html, /model-library-provider-actions/);
  assert.match(html, /model-library-list aml-model-grid/);
  assert.match(html, /已授权 2 \/ 0 个模型/);
  assert.match(html, /data-action="toggle-provider"/);
  for (const action of ['quota-provider', 'trace-provider', 'enable-provider', 'disable-provider']) assert.ok(html.includes(encodeURIComponent(action)));
  await new Promise(resolve => setImmediate(resolve));
  assert.match(f.nodes.get('.aml-team-tabs').innerHTML, /3 成员.*默认.*前沿/);
  f.lib.destroy();
});

test('AdminLibraryText translates buttons, parameterized cards and preserves caller names', async () => {
  const f = fixture();
  const english = JSON.parse(fs.readFileSync(path.join(__dirname, '../lang/en.json'), 'utf8'));
  f.context.window.t = (key, vars) => String(english[key] || key).replace(/\{(\w+)\}/g, (match, name) => vars?.[name] ?? match);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/admin-library-i18n.js'), 'utf8'), f.context);
  f.lib.mount(f.container);
  assert.match(f.container.innerHTML, /Create TEAM/);
  assert.match(f.container.innerHTML, /Search TEAM names/);
  const card = f.lib.card({ model_id: 'm', name: 'Sample Model', system_enabled: true, test_ok: true, model_multiplier: 2, input_price_per_1k_tokens: 0 });
  assert.match(card, />Sample Model</);
  assert.doesNotMatch(card, /Test passed/);
  assert.match(f.lib.card({ model_id: 'm', test_ok: false }), /ml-model-test-badge fail/);
  assert.match(card, /×2\.00/);
  assert.match(card, /Credits \/ 1M tokens|积分 \/ 百万 Token/);
  assert.match(f.lib.pagination(2, 10, 30, 'model-page'), /Page 2 \/ 3, 30 total/);
  assert.equal(f.listeners.get('i18n:ready'), f.lib._language);
  f.lib.destroy();
  assert.equal(f.listeners.has('i18n:ready'), false);
});

test('model library renders console-style quota cards, manual refresh and history action', async () => {
  const f = fixture();
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/provider-quota-overview.js'), 'utf8'), f.context);
  const providers = [{ id: 'p1', name: 'Alpha', quota: { periods: [{ label: '每月', percent: 42.4 }] } }];
  const refreshed = [{ id: 'p1', name: 'Alpha', quota: { periods: [{ label: '每月', percent: 60 }] } }];
  const quotaRequests = [];
  f.lib.request = async (url, options = {}) => {
    if (url.startsWith('/api/admin/providers/quota')) quotaRequests.push({ url, method: options.method || 'GET' });
    return options.method === 'POST' ? { providers: refreshed } : { providers };
  };
  const calls = [];
  f.context.window.CrewRouterQuotaStats = {
    syncSummaries: scope => calls.push(['syncSummaries', scope]),
    setProviderSummaries: (scope, list) => calls.push(['setProviderSummaries', scope, list.length]),
    open: scope => calls.push(['open', scope])
  };
  f.lib.mount(f.container);
  const sectionHtml = f.container.innerHTML;
  assert.match(sectionHtml, /class="ml-model-quota-section[^"]*"[^>]*data-liquid-surface="panel"/);
  assert.match(sectionHtml, /data-quota-grid/);
  assert.match(sectionHtml, /ml-model-quota-refresh[^>]*data-action="refresh-quotas"/);
  assert.doesNotMatch(sectionHtml, /data-quota-context="overview"/);

  const gridNode = f.nodes.get('[data-quota-grid]') || (() => { const n = { innerHTML: '', querySelectorAll: () => [] }; f.nodes.set('[data-quota-grid]', n); return n; })();
  const sectionNode = f.container.querySelector('[data-quota-section]');
  sectionNode.style = { display: 'none' };
  sectionNode.querySelector = sel => sel === '[data-quota-grid]' ? gridNode : null;
  await f.lib.loadQuotaOverview();
  assert.equal(sectionNode.style.display, 'block');
  assert.match(gridNode.innerHTML, /ml-model-quota-card/);
  assert.match(gridNode.innerHTML, /42%|42\.4/);
  assert.deepEqual(quotaRequests, [{ url: '/api/admin/providers/quota', method: 'GET' }]);

  quotaRequests.length = 0;
  await f.click('refresh-quotas');
  assert.deepEqual(quotaRequests, [{ url: '/api/admin/providers/quota/refresh', method: 'POST' }]);
  assert.match(gridNode.innerHTML, /60%/);
  await f.click('quota-history');
  assert.deepEqual(calls.at(-1), ['open', 'admin']);
  f.lib.destroy();
});

test('providers stay collapsed without model requests on render and load lazily with staggered entrance', async () => {
  const f = fixture();
  f.lib.container = f.container;
  f.lib.providers = [{ provider_id: 'p1', name: 'P1', model_count: 3 }];
  f.lib.stats = { provider_count: 1, model_count: 3 };
  const dirNode = f.container.querySelector('.aml-directory');
  dirNode.querySelectorAll = () => [];
  f.lib.pagination = () => '';
  f.lib.renderDirectory();
  assert.equal(f.lib.expanded.size, 0, '目录渲染不得自动把供应商加入展开集合');
  assert.match(dirNode.innerHTML, /aml-provider collapsed/);
  assert.match(dirNode.innerHTML, /aria-expanded="false"/);

  const classes = new Set(['collapsed']);
  const content = { hidden: true };
  const grid = { innerHTML: '', querySelectorAll: () => [] };
  const providerEl = {
    dataset: { provider: 'p1' },
    classList: { add: c => classes.add(c), remove: c => classes.delete(c), toggle: (c, on) => on ? classes.add(c) : classes.delete(c), contains: c => classes.has(c) },
    querySelector: sel => sel === '.aml-provider-content' ? content : sel === '.aml-model-grid' ? grid : { innerHTML: '' }
  };
  f.lib.providerElement = () => providerEl;
  const loads = [];
  const renders = [];
  f.lib.loadProvider = async id => {
    loads.push(id);
    f.lib.groups.set(id, { items: [{ model_id: 'm1' }], page: 1, limit: 24, total: 1 });
  };
  f.lib.renderProvider = (id, options) => renders.push({ id, options });
  const btn = { dataset: { action: 'expand', id: 'p1' }, disabled: false, setAttribute() {} };
  await f.lib.onClick({ target: { closest: () => btn } });
  assert.deepEqual(loads, ['p1']);
  assert.equal(content.hidden, false);
  assert.equal(classes.has('collapsed'), false);

  await f.lib.onClick({ target: { closest: () => btn } });
  assert.equal(content.hidden, true);
  assert.equal(classes.has('collapsed'), true);
  await f.lib.onClick({ target: { closest: () => btn } });
  assert.deepEqual(loads, ['p1'], '已缓存的供应商再次展开不重复请求');
  assert.equal(renders.length, 1);
  assert.equal(renders[0].id, 'p1');
  assert.equal(renders[0].options.animate, true);
  f.lib.destroy();
});

test('provider tags are deduplicated option labels passed to the shared filter bar', () => {
  const f = fixture();
  f.lib.container = f.container;
  const calls = [];
  f.lib.filterBar = { setOptions: (key, items) => calls.push([key, items]), setState() {}, setView() {}, render() {}, refreshVisibility() {} };
  f.lib.updateOptions({ providers: [
    { id: 'p', name: 'P', tags: [{ id: 3, name: '<tag>' }] },
    { id: 'q', name: 'Q', tags: [{ id: 3, name: '<tag>' }, { id: 4, name: 'second' }] }
  ], series: [] });
  const tagItems = calls.find(([key]) => key === 'tag')?.[1] || [];
  assert.equal(JSON.stringify(tagItems), JSON.stringify([{ value: '3', label: '<tag>' }, { value: '4', label: 'second' }]));
});

test('personal TEAMs are grouped and collapsed by default, search opens matches', () => {
  const f = fixture();
  f.lib.container = f.container;
  f.lib.teams = [{ id: 1, name: 'Shared' }, { id: 2, name: 'Private', is_personal: true }];
  f.lib.renderTeams();
  assert.doesNotMatch(f.nodes.get('.aml-team-tabs').innerHTML, /Private/);
  assert.match(f.nodes.get('.aml-team-results').innerHTML, /class="aml-personal-teams" ><summary>/);
  f.lib.renderTeams('Private');
  assert.match(f.nodes.get('.aml-team-results').innerHTML, /class="aml-personal-teams" open/);
});

test('i18n ready locally redraws while preserving pages, filters, selection and model data without requests', async () => {
  const f = fixture();
  f.lib.mount(f.container);
  await new Promise(resolve => setImmediate(resolve));
  f.lib.total = 2;
  f.lib.page = 3;
  f.lib.filters.q = 'typing';
  f.lib.selected.add('m');
  f.lib.expanded.add('p');
  const group = { items: [{ model_id: 'm', name: 'original', system_enabled: true }], page: 2, total: 30, limit: 24 };
  f.lib.groups.set('p', group);
  f.lib.container.querySelector('.aml-more-filters').open = true;
  f.context.document.createElement = () => ({ innerHTML: '', content: { querySelector: selector => ({ selector }) } });
  for (const selector of ['.aml-header', '.aml-toolbar']) f.nodes.get(selector) || f.container.querySelector(selector);
  for (const selector of ['.aml-header', '.aml-toolbar']) f.nodes.get(selector).replaceWith = () => {};
  f.container.querySelector('.aml-team-more').querySelector = () => ({ textContent: '' });
  let renders = 0;
  f.lib.providerElement = () => null;
  f.lib.renderProvider = id => { assert.equal(id, 'p'); renders++; };
  const calls = f.calls.length;
  f.listeners.get('i18n:ready')();
  assert.equal(f.calls.length, calls);
  assert.equal(f.lib.page, 3);
  assert.equal(f.lib.filters.q, 'typing');
  assert.equal(f.lib.selected.has('m'), true);
  assert.equal(f.lib.expanded.has('p'), true);
  assert.equal(f.lib.groups.get('p'), group);
  assert.equal(group.page, 2);
  assert.equal(renders, 1);
  assert.equal(f.nodes.get('.aml-more-filters').open, true);
  f.lib.destroy();
});

test('provider and model switches express TEAM authorization in TEAM scope and global enable in global scope', () => {
  const f = fixture();
  f.lib.canManageTeams = () => true;
  const item = { id: 'p1', name: 'P1', provider_enabled: false, model_count: 4, team_enabled_count: 4, system_enabled_count: 3 };
  f.lib.teamId = '7';
  assert.equal(f.context.window.AdminLibraryConsoleView.providerSwitchChecked(f.lib, item), true);
  assert.equal(f.context.window.AdminLibraryConsoleView.providerSwitchChecked(f.lib, { ...item, team_enabled_count: 2 }), false);
  const html = f.context.window.AdminLibraryConsoleView.provider(f.lib, item);
  assert.match(html, /TEAM 授权供应商 P1/);
  assert.match(html, /aria-checked="true" checked/);
  assert.match(html, /data-enabled="false"/);
  assert.doesNotMatch(html, /provider-disabled-overlay/);
  assert.match(html, /全局已关闭/);

  f.lib.teamId = '';
  assert.equal(f.context.window.AdminLibraryConsoleView.providerSwitchChecked(f.lib, { ...item, provider_enabled: false, team_enabled_count: 4 }), false);
  assert.equal(f.context.window.AdminLibraryConsoleView.providerSwitchChecked(f.lib, { ...item, provider_enabled: true }), true);
  const gHtml = f.context.window.AdminLibraryConsoleView.provider(f.lib, item);
  assert.match(gHtml, /全局启用供应商 P1/);
  assert.doesNotMatch(gHtml, /TEAM 授权供应商/);

  const cardTeam = f.context.window.AdminLibraryConsoleView.card({ ...f.lib, teamId: '7' }, { model_id: 'm1', name: 'M1', system_enabled: false, team_enabled: true, provider_enabled: false });
  assert.match(cardTeam, /TEAM 授权 M1/);
  assert.match(cardTeam, /aria-checked="true" checked/);
  const cardGlobal = f.context.window.AdminLibraryConsoleView.card({ ...f.lib, teamId: '' }, { model_id: 'm1', name: 'M1', system_enabled: false, team_enabled: true });
  assert.match(cardGlobal, /全局启用 M1/);
  assert.match(cardGlobal, /aria-checked="false"/);
  f.lib.destroy();
});

test('TEAM provider switch batch-authorizes via team_models API without touching global provider enable', async () => {
  const f = fixture();
  f.lib.container = f.container;
  f.lib.teamId = '7';
  f.lib.teams = [{ id: 7, name: '研发' }];
  f.lib.providers = [{ id: 'p1', name: 'P1', provider_enabled: false, model_count: 4, team_enabled_count: 1 }];
  f.context.confirm = async () => true;
  const globalToggles = [];
  f.app.toggleProviderEnabled = async (id, enabled) => { globalToggles.push({ id, enabled }); };
  const reqs = [];
  f.lib.request = async (url, options = {}) => {
    reqs.push({ url, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null });
    if (url.includes('/models/batch')) return { updated: 4, cleared_keys: 2 };
    return { items: [], providers: f.lib.providers, total: 1, stats: { provider_count: 1, model_count: 4 } };
  };
  // Switch for unauthorized provider: aria-checked=false -> data-enabled=true (target enable)
  await f.click('toggle-provider', { id: 'p1', enabled: 'true' });
  assert.deepEqual(globalToggles, [], 'TEAM 模式不调用全局供应商开关');
  const batch = reqs.find(r => r.url.includes('/api/admin/teams/7/models/batch'));
  assert.ok(batch, '请求 TEAM 批量授权接口');
  assert.equal(batch.method, 'POST');
  assert.deepEqual(batch.body, { enabled: true, provider: 'p1' });

  // Switch for authorized provider: data-enabled=false (target cancel authorization)
  reqs.length = 0;
  await f.click('toggle-provider', { id: 'p1', enabled: 'false' });
  assert.deepEqual(reqs.find(r => r.url.includes('/models/batch')).body, { enabled: false, provider: 'p1' });
  assert.deepEqual(globalToggles, []);

  // Global scope still calls global toggleProviderEnabled
  f.lib.teamId = '';
  await f.click('toggle-provider', { id: 'p1', enabled: 'false' });
  assert.deepEqual(globalToggles, [{ id: 'p1', enabled: false }]);
  f.lib.destroy();
});

test('TEAM single model switch can authorize system-disabled models without global toggle', async () => {
  const f = fixture();
  f.lib.container = f.container;
  f.lib.teamId = '7';
  f.lib.teams = [{ id: 7, name: '研发' }];
  f.lib.groups.set('p1', { items: [{ model_id: 'm1', system_enabled: false, enabled: false, team_enabled: false }], page: 1, limit: 24, total: 1 });
  f.context.confirm = async () => true;
  const reqs = [];
  f.lib.request = async (url, options = {}) => {
    reqs.push({ url, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null });
    if (url.includes('/model-library')) return { items: [], total: 0, stats: {} };
    return { cleared_keys: 0, enabled: true };
  };
  await f.click('toggle-model', { id: 'm1', enabled: 'true' });
  assert.doesNotMatch(f.nodes.get('.aml-notice')?.textContent || '', /系统模型已关闭/);
  const put = reqs.find(r => r.url.includes('/teams/7/models/m1'));
  assert.ok(put, '调用 TEAM 单模型授权接口');
  assert.equal(put.method, 'PUT');
  assert.deepEqual(put.body, { enabled: true });
  assert.match(f.nodes.get('.aml-notice')?.textContent || '', /已授权 1 个模型给 TEAM/);
  assert.ok(!reqs.some(r => r.url.includes('/models/batch-update')), '不调用全局模型批量启用接口');
  f.lib.destroy();
});

test('admin merges snapshot and stats quota accounts without name duplicates and keeps section visible', async () => {
  const f = fixture();
  f.lib.container = f.container;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/provider-quota-overview.js'), 'utf8'), f.context);
  const sectionNode = f.container.querySelector('[data-quota-section]');
  const gridNode = { innerHTML: '', querySelectorAll: () => [] };
  sectionNode.style = { display: 'block' };
  sectionNode.querySelector = sel => sel === '[data-quota-grid]' ? gridNode : null;
  f.lib.request = async url => {
    if (url === '/api/admin/providers/quota') return { providers: [{ id: 'p1', name: 'Alpha', quota: { periods: [{ label: '每月', percent: 40 }] } }] };
    if (url.startsWith('/api/admin/stats/provider-quota')) return { accounts: [
      { provider_id: 'p1-alias', provider_name: 'Alpha', kind: 'balance', unit: 'USD', remaining: 5, total: 10 },
      { provider_id: 'p2', provider_name: 'Magpie', kind: 'window', window_key: 'copilot/x:Chat requests', unit: 'percent', used_percent: 12.5, resets_at: null },
      { provider_id: 'p3', provider_name: 'EmptyFail', kind: null, status: 'failed' }
    ] };
    return { items: [], total: 0, stats: {} };
  };
  await f.lib.loadQuotaOverview();
  assert.equal(sectionNode.style.display, 'block');
  assert.equal((gridNode.innerHTML.match(/<article/g) || []).length, 2, '按名称去重后保留 Alpha 快照与新增 Magpie 两张卡');
  assert.match(gridNode.innerHTML, /Magpie/);
  assert.match(gridNode.innerHTML, /12\.5%|13%/);
  assert.doesNotMatch(gridNode.innerHTML, /EmptyFail/);

  f.lib.request = async () => { throw new Error('network down'); };
  f.lib._quotaLoadedOnce = false;
  await f.lib.loadQuotaOverview();
  assert.equal(sectionNode.style.display, 'block', '接口失败时额度区块仍保持可见并显示错误提示');
  assert.match(gridNode.innerHTML, /加载失败/);
  f.lib.destroy();
});
