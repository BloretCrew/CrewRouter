'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildPages } = require('../tui/pages');

const makeRuntime = (client = { isAdmin: true }) => ({ client, cfg: { tui: { days: 30 } }, profileName: 'test' });
const pageById = (id, runtime = makeRuntime()) => buildPages(runtime).find(page => page.id === id);

test('provider tag page creates and deletes tags through supported endpoints', async () => {
  const calls = [];
  const api = async (path, options = {}) => {
    calls.push({ path, options });
    if (path === '/api/admin/provider-tags') return [{ id: 2, name: 'Featured', color: '#123456' }];
    return {};
  };
  const page = pageById('provider-tags');
  const data = await page.load(api);
  const tag = data.sections[0].rows[0];
  await tag.run({ choose: async () => 'delete', confirm: async () => false });
  assert.equal(calls.some(call => call.options.method === 'DELETE'), false);
  await tag.run({ choose: async () => 'delete', confirm: async () => true, notify() {}, refresh: async () => {} });
  assert.equal(calls.at(-1).path, '/api/admin/provider-tags/2');
  assert.equal(calls.at(-1).options.method, 'DELETE');
  const create = data.actions.find(action => action.label === '新建标签');
  await create.run({ form: async () => ({ name: 'Priority', color: '#ff0000' }), notify() {}, refresh: async () => {} });
  assert.deepEqual(calls.at(-1).options.body, { name: 'Priority', color: '#ff0000' });
});

test('provider assignment uses the confirmed replacement tag id list', async () => {
  const calls = [];
  const provider = { id: 'p1', name: 'Provider', base_url: 'https://example.test', format: 'openai', enabled: true, created_by: null, tags: [{ id: 1, name: 'Old' }] };
  const api = async (path, options = {}) => {
    calls.push({ path, options });
    if (path === '/api/admin/providers') return { items: [provider], total: 1, stats: { total: 1, enabledCount: 1, globalCount: 1, userCount: 0, tags: [{ id: 1, name: 'Old' }, { id: 2, name: 'Featured' }] } };
    if (path === '/api/admin/provider-tags') return [{ id: 1, name: 'Old' }, { id: 2, name: 'Featured' }];
    if (path === '/api/admin/providers/p1') return provider;
    return {};
  };
  const client = {
    get: async (path, options = {}) => { calls.push({ path, options }); if (path === '/api/admin/providers') return { items: [provider], total: 1, stats: { total: 1, enabledCount: 1, globalCount: 1, userCount: 0, tags: [{ id: 1, name: 'Old' }, { id: 2, name: 'Featured' }] } }; if (path === '/api/user/my-providers') return []; if (path === '/api/user/providers') return []; return path === '/api/admin/provider-tags' ? [{ id: 1, name: 'Old' }, { id: 2, name: 'Featured' }] : provider; },
    put: async (path, body) => { calls.push({ path, options: { method: 'PUT', body } }); return {}; },
  };
  const page = pageById('providers', makeRuntime(client));
  const data = await page.load(api);
  let choices = 0;
  await data.sections[0].rows[0].run({
    choose: async (_title, options) => { choices++; return choices === 1 ? 'tags' : choices === 2 ? options.find(item => item.label.includes('Featured')).value : '__save__'; },
    confirm: async () => true, notify() {}, refresh: async () => {},
  });
  const write = calls.find(call => call.path === '/api/admin/providers/p1/tags');
  assert.equal(write.options.method, 'PUT');
  assert.deepEqual(write.options.body.tagIds.sort(), [1, 2]);
});

test('provider sync enables upstream models but preserves locally disabled ones', async () => {
  const calls = [];
  const provider = { id: 'p1', name: 'Provider', base_url: 'https://example.test', format: 'openai', enabled: true };
  const client = {
    get: async (path, options = {}) => {
      calls.push({ path, options });
      if (path === '/api/admin/providers') return { items: [provider], total: 1, stats: {} };
      if (path === '/api/admin/provider-tags') return [];
      if (path === '/api/admin/providers/p1') return provider;
      if (path === '/api/admin/providers/p1/fetch-models') return {
        models: [{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }],
        existingById: { m1: { enabled: true }, m2: { enabled: false } },
        existingModels: [{ id: 'm1', enabled: true }, { id: 'm2', enabled: false }, { id: 'gone', enabled: true }],
      };
      return {};
    },
    post: async (path, body) => { calls.push({ path, options: { method: 'POST', body } }); return { added: 1, enabled: 1, disabled: 1 }; },
  };
  const page = pageById('providers', makeRuntime(client));
  const data = await page.load(async () => ({}));
  let mode = '';
  await data.sections[0].rows[0].run({
    choose: async (_title, options) => {
      if (options.some(option => option.value === 'sync')) { mode = 'action'; return 'sync'; }
      if (options.some(option => option.value === 'keep')) { mode = 'sync'; return 'keep'; }
      return null;
    },
    confirm: async () => true,
    show: async () => {},
    notify() {}, refresh: async () => {},
  });
  assert.equal(mode, 'sync');
  const sync = calls.find(call => call.path === '/api/admin/providers/p1/sync-models');
  assert.deepEqual(sync.options.body.enabledModelIds.sort(), ['gone', 'm1', 'm3']);
});

test('provider batch sync supports selected providers and stale-disabling options', async () => {
  const calls = [];
  const providers = [
    { id: 'p1', name: 'Provider One', base_url: 'https://one.test', format: 'openai', enabled: true },
    { id: 'p2', name: 'Provider Two', base_url: 'https://two.test', format: 'openai', enabled: true },
  ];
  const client = {
    get: async (path) => {
      calls.push({ path });
      if (path === '/api/admin/providers') return { items: providers, total: 2, stats: {} };
      if (path === '/api/admin/provider-tags') return [];
      if (path === '/api/admin/providers/p1/fetch-models') return { models: [{ id: 'm1' }, { id: 'm2' }], existingById: { m2: { enabled: false } }, existingModels: [{ id: 'gone', enabled: true }] };
      if (path === '/api/admin/providers/p2/fetch-models') return { models: [{ id: 'x1' }], existingById: { x1: { enabled: false } }, existingModels: [] };
      return {};
    },
    post: async (path, body) => { calls.push({ path, options: { method: 'POST', body } }); return { added: 1, enabled: 2, disabled: 1 }; },
  };
  const runtime = makeRuntime(client);
  const page = pageById('providers', runtime);
  const first = await page.load(async () => ({}));
  await first.sections[0].rows[0].run({ choose: async (_title, options) => options.some(option => option.value === 'select') ? 'select' : null, notify() {}, refresh: async () => {} });
  assert.deepEqual(runtime.providerSelectedIds, ['p1']);
  const data = await page.load(async () => ({}));
  const action = data.actions.find(item => item.label.startsWith('批量同步模型'));
  assert.match(action.label, /已选 1/);
  let shown = '';
  await action.run({
    choose: async (_title, options) => { assert.ok(options.some(option => option.value === 'page')); return options.some(option => option.value === 'selected') ? 'selected' : null; },
    form: async () => ({ enableNew: true, disableStale: true }),
    confirm: async () => true,
    show: async (_title, body) => { shown = body; },
    notify() {}, refresh: async () => {},
  });
  assert.match(shown, /成功 1 个 · 失败 0 个 · 新增模型 1 · 启用 2 · 停用 1/);
  const sync = calls.find(call => call.path === '/api/admin/providers/p1/sync-models');
  assert.deepEqual(sync.options.body.enabledModelIds, ['m1']);
  assert.equal(runtime.providerSelectedIds.length, 0);
});

test('provider quota script editor loads defaults and saves CPA account selections', async () => {
  const calls = [];
  const provider = { id: 'p1', name: 'Provider', base_url: 'https://example.test', format: 'openai', enabled: true };
  const client = {
    get: async (path) => {
      calls.push({ path });
      if (path === '/api/admin/providers') return { items: [provider], total: 1, stats: {} };
      if (path === '/api/admin/provider-tags') return [];
      if (path === '/api/admin/providers/p1/default-quota-script') return { script: '{"request":{"url":"x"},"extractor":{"type":"json"}}' };
      if (path === '/api/admin/providers/p1') return { ...provider, quota_mode: 'cpa', quota_script: '', cpa_management_url: 'https://cpa.test' };
      return {};
    },
    post: async (path, body) => {
      calls.push({ path, options: { method: 'POST', body } });
      if (path === '/api/admin/providers/cpa/accounts') return { accounts: [{ auth_index: 'auth-1', provider: 'codex', label: 'Main' }] };
      return { success: true };
    },
  };
  const data = await pageById('providers', makeRuntime(client)).load(async () => ({}));
  let formFields = null;
  let stage = 'action';
  await data.sections[0].rows[0].run({
    choose: async (_title, options) => {
      if (stage === 'action') { stage = 'account'; return 'quota-script'; }
      assert.ok(options.some(option => option.value === 'auth-1'));
      return 'auth-1';
    },
    form: async (_title, fields) => { formFields = fields; return { script: fields[0].value }; },
    confirm: async () => true,
    show: async () => {},
    notify() {}, refresh: async () => {},
  });
  assert.ok(calls.some(call => call.path === '/api/admin/providers/cpa/accounts'));
  assert.match(formFields[0].value, /"auth_index": "auth-1"/);
  const save = calls.find(call => call.path === '/api/admin/providers/p1/quota-script');
  assert.equal(save.options.body.script, formFields[0].value);
});

test('provider OAuth and OpenCode configuration imports post parsed credentials', async () => {
  const calls = [];
  const provider = { id: 'p1', name: 'Provider', base_url: 'https://example.test', format: 'openai', enabled: true };
  const client = {
    get: async (path) => {
      calls.push({ path });
      if (path === '/api/admin/providers') return { items: [provider], total: 1, stats: {} };
      if (path === '/api/admin/provider-tags') return [];
      return {};
    },
    post: async (path, body) => { calls.push({ path, options: { method: 'POST', body } }); return path === '/api/admin/import-opencode' ? { imported: { created: 1, updated: 0, models: 2 } } : { success: true }; },
  };
  const runtime = makeRuntime(client);
  const data = await pageById('providers', runtime).load(async () => ({}));
  let stage = 'action';
  await data.sections[0].rows[0].run({
    choose: async () => { if (stage === 'action') { stage = 'kind'; return 'import-oauth'; } return 'codex'; },
    form: async () => ({ config: JSON.stringify({ tokens: { access_token: 'token-1', refresh_token: 'refresh-1' } }) }),
    confirm: async () => true,
    notify() {}, refresh: async () => {},
  });
  const oauth = calls.find(call => call.path === '/api/admin/import-codex');
  assert.equal(oauth.options.body.providerId, 'p1');
  assert.equal(oauth.options.body.config.tokens.access_token, 'token-1');

  let shown = '';
  await data.actions.find(action => action.label === '导入 OpenCode / Claude 配置').run({
    form: async () => ({ providerName: 'Imported', providerId: '', config: JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://api.test', ANTHROPIC_AUTH_TOKEN: 'key-1' } }) }),
    confirm: async () => true,
    show: async (_title, body) => { shown = body; },
    refresh: async () => {},
  });
  const imported = calls.find(call => call.path === '/api/admin/import-opencode');
  assert.equal(imported.options.body.providerName, 'Imported');
  assert.equal(imported.options.body.config.env.ANTHROPIC_AUTH_TOKEN, 'key-1');
  assert.match(shown, /新增供应商：1 个/);
});

test('provider basic edit preserves quota, key and proxy settings', async () => {
  const calls = [];
  const provider = {
    id: 'p1', name: 'Provider', base_url: 'https://example.test', format: 'openai', enabled: true,
    quota_enabled: true, quota_mode: 'newapi', proxy_enabled: true, proxy_mode: 'single', proxy_url: 'http://proxy.test:8080',
    key_mode: 'script', key_script: 'return token', key_refresh_interval: 120, api_key_select_mode: 'weight',
    api_keys: [{ key: 'secret-one', weight: 1 }],
  };
  const client = {
    get: async (path, options = {}) => {
      calls.push({ path, options });
      if (path === '/api/admin/providers') return { items: [provider], total: 1, stats: {} };
      if (path === '/api/admin/provider-tags') return [];
      if (path === '/api/admin/providers/p1') return provider;
      return {};
    },
    post: async (path, body) => { calls.push({ path, options: { method: 'POST', body } }); return { success: true }; },
  };
  const page = pageById('providers', makeRuntime(client));
  const data = await page.load(async () => ({}));
  await data.sections[0].rows[0].run({
    choose: async (_title, options) => options.some(option => option.value === 'edit') ? 'edit' : null,
    form: async (_title, fields) => Object.fromEntries(fields.map(field => [field.name, field.value])),
    confirm: async () => true,
    notify() {}, refresh: async () => {},
  });
  const write = calls.find(call => call.path === '/api/admin/providers' && call.options.method === 'POST');
  assert.equal(write.options.body.enabled, true);
  assert.equal(write.options.body.quota_enabled, true);
  assert.equal(write.options.body.quota_mode, 'newapi');
  assert.equal(write.options.body.proxy_enabled, true);
  assert.equal(write.options.body.proxy_mode, 'single');
  assert.equal(write.options.body.proxy_url, 'http://proxy.test:8080');
  assert.equal(write.options.body.key_mode, 'script');
  assert.equal(write.options.body.key_script, 'return token');
  assert.equal(write.options.body.key_refresh_interval, 120);
  assert.equal(write.options.body.api_key_select_mode, 'weight');
  assert.equal(write.options.body.api_keys, undefined, 'basic edit must not resend stored keys');
});

test('provider key list management saves weights and enabled flags', async () => {
  const calls = [];
  const provider = {
    id: 'p1', name: 'Provider', base_url: 'https://example.test', format: 'openai', enabled: true,
    api_keys: [{ key: 'secret-one', weight: 2, enabled: false, label: 'Primary' }, { key: 'secret-two', weight: 1, enabled: true, label: 'Backup' }],
  };
  const client = {
    get: async (path, options = {}) => {
      calls.push({ path, options });
      if (path === '/api/admin/providers') return { items: [provider], total: 1, stats: {} };
      if (path === '/api/admin/provider-tags') return [];
      if (path === '/api/admin/providers/p1') return provider;
      return {};
    },
    post: async (path, body) => { calls.push({ path, options: { method: 'POST', body } }); return { success: true }; },
  };
  const data = await pageById('providers', makeRuntime(client)).load(async () => ({}));
  await data.sections[0].rows[0].run({
    choose: async (_title, options) => {
      if (options.some(option => option.value === 'manage-keys')) return 'manage-keys';
      if (options.some(option => option.value === 'save')) return 'save';
      return null;
    },
    ask: async () => null,
    confirm: async () => true,
    show: async () => {},
    notify() {}, refresh: async () => {},
  });
  const write = calls.find(call => call.path === '/api/admin/providers' && call.options.method === 'POST');
  assert.deepEqual(write.options.body.api_keys, [
    { key: 'secret-one', weight: 2, enabled: false, label: 'Primary' },
    { key: 'secret-two', weight: 1, enabled: true, label: 'Backup' },
  ]);
});
