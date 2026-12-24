'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadInSandbox(file, extra = {}) {
  const sandbox = { module: { exports: {} }, globalThis: {}, console, URLSearchParams, ...extra };
  sandbox.window = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), sandbox);
  return sandbox;
}

test('CrewFeatures registers manifests and resolves scopes & routes', () => {
  const s = loadInSandbox('public/js/shared/feature-registry.js');
  const reg = s.CrewFeatures;
  reg.define('demo', {
    manifest: {
      routes: ['demoPersonal', 'demoTeam'],
      scopes: ['personal', 'team'],
      scopePages: { personal: 'demoPersonal', team: 'demoTeam' }
    },
    create(ctx) {
      return { ctx, mount(el) { this.mounted = el; }, onShow() { this.shown = (this.shown || 0) + 1; }, onHide() {} };
    }
  });
  assert.equal(reg.findForPage('demoPersonal', 'personal')?.manifest.id, 'demo');
  assert.equal(reg.findForPage('demoTeam', 'team')?.manifest.id, 'demo');
  assert.equal(reg.findForPage('adminOnlyPage', 'team'), null);
});

test('CrewFeatures bridge delegates to per-host scoped instance and survives legacy writes', async () => {
  const s = loadInSandbox('public/js/shared/feature-registry.js', {
    document: { body: { classList: { contains: () => false } }, getElementById: id => (id === 'pagePage' ? { dataset: {}, classList: { add() {} } } : null) }
  });
  const reg = s.CrewFeatures;
  s.CrewApiClient = { forScope: scope => ({ scope }) };
  reg.define('p', {
    manifest: {
      routes: ['page'], scopes: ['personal'], scopePages: { personal: 'page' },
      bridge: ['ping'], bridgeProps: ['pageNum']
    },
    create(ctx) {
      let n = 0;
      return { mount() {}, async ping(v) { n++; return `${ctx.scope}:${v}`; }, get pageNum() { return n; } };
    }
  });
  const proto = {};
  reg.installBridge(proto, 'page');
  proto.pageNum = 99; // must not throw
  assert.equal(await proto.ping('ok'), 'personal:ok');
  assert.equal(proto.pageNum, 1);
});

test('CrewApiClient normalizes items/logs and maps scope to correct base path', async () => {
  const calls = [];
  const fetchMock = async url => ({
    ok: true,
    json: async () => url.includes('/audit-logs')
      ? { logs: [{ id: 1 }], total: 21, page: 2, limit: 20 }
      : { items: [{ fingerprint: 'a' }], total: 1, page: 1, pageSize: 20 }
  });
  const sandbox = { window: {}, fetch: fetchMock, URLSearchParams, module: { exports: {} } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'public/js/shared/api-client.js'), 'utf8'), sandbox);
  const team = sandbox.window.CrewApiClient.forScope('team');
  const personal = sandbox.window.CrewApiClient.forScope('personal');
  const audit = await team.audit.list({ page: 2, pageSize: 20, q: 'x' });
  assert.deepEqual(audit.items, [{ id: 1 }]);
  assert.equal(audit.totalPages, 2);
  assert.equal(team.scope, 'team');
  assert.equal(personal.scope, 'personal');
  // intercept to assert base path
  const urls = [];
  const sb2 = { window: {}, fetch: async u => { urls.push(u); return { ok: true, json: async () => ({ items: [] }) }; }, URLSearchParams, module: { exports: {} } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'public/js/shared/api-client.js'), 'utf8'), sb2);
  await sb2.window.CrewApiClient.forScope('team').prompts.list();
  await sb2.window.CrewApiClient.forScope('personal').prompts.list();
  assert.ok(urls[0].startsWith('/api/admin/custom-instructions?'));
  assert.ok(urls[1].startsWith('/api/user/custom-instructions?'));
});
