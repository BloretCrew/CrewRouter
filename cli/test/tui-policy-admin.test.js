'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildPages } = require('../tui/pages');

const runtime = isAdmin => ({ client: { isAdmin }, cfg: { tui: { days: 30 } }, profileName: 'test' });
const pageById = (id, isAdmin = true) => buildPages(runtime(isAdmin)).find(page => page.id === id);

test('policy member page uses web member filters and renders member actions', async () => {
  const calls = [];
  const api = async (path, options = {}) => { calls.push({ path, options }); return { page: 1, total: 1, items: [{ id: 7, username: 'alice', email: 'a@example.test', team_id: 2, team_name: 'Team A', team_role: 'member', policy_count: 1, hits_24h: 2 }] }; };
  const result = await pageById('admin-policy-members').load(api);
  assert.equal(calls[0].path, '/api/admin/policy-members');
  assert.equal(calls[0].options.query.limit, 50);
  assert.ok(result.sections[0].rows[0].label.includes('alice'));
  assert.ok(result.actions.some(action => action.label === '搜索成员'));
});

test('policy approval row confirms before sending a decision', async () => {
  const calls = [];
  const api = async (path, options = {}) => { calls.push({ path, options }); return path === '/api/admin/policy-approvals' ? { items: [{ id: 11, kind: 'request', policy_name: 'Model gate', requested_by_name: 'alice', status: 'pending', preview: { model: 'x' } }] } : { success: true }; };
  const result = await pageById('admin-policy-approvals').load(api);
  const row = result.sections[0].rows[0];
  await row.run({ choose: async () => 'approve', confirm: async () => false, ask: async () => '' });
  assert.equal(calls.some(call => call.path.endsWith('/decide')), false);
  await row.run({ choose: async () => 'approve', confirm: async () => true, notify() {}, refresh: async () => {} });
  assert.deepEqual(calls.find(call => call.path.endsWith('/decide')).options.body, { decision: 'approve' });
});

test('policy notification endpoints are not queried for an unverified administrator', async () => {
  const page = pageById('admin-policy-notifications', null);
  const calls = [];
  const result = await page.load(async (path, options) => { calls.push({ path, options }); return []; });
  assert.deepEqual(calls, []);
  assert.match(result.sections[0].rows[0].label, /管理员/);
});

test('policy channel creation sends selected type and secret config only after confirmation', async () => {
  const calls = [];
  const api = async (path, options = {}) => {
    calls.push({ path, options });
    if (path === '/api/admin/policy-channels') return [];
    if (path === '/api/admin/policy-alert-rules') return [];
    if (path.includes('/analytics')) return { totals: {}, rows: [] };
    return { id: 8 };
  };
  const result = await pageById('admin-policy-notifications', true).load(api);
  const action = result.actions.find(item => item.label === '新建通知渠道');
  const values = { name: 'Ops', type: 'webhook', min_severity: 'critical', url: 'https://hooks.example.test/x', secret: 'secret-value', port: '514' };
  await action.run({ form: async () => values, confirm: async () => false });
  assert.equal(calls.some(call => call.options.method === 'POST' && call.path === '/api/admin/policy-channels'), false);
  let confirmation;
  await action.run({ form: async () => values, confirm: async (_title, message) => { confirmation = message; return true; }, notify() {}, refresh: async () => {} });
  const create = calls.find(call => call.options.method === 'POST' && call.path === '/api/admin/policy-channels');
  assert.equal(create.options.body.config.secret, 'secret-value');
  assert.ok(!confirmation.includes('secret-value'));
});

test('policy settings preserve current allowlist defaults and send complete settings payload', async () => {
  const calls = [];
  const api = async (path, options = {}) => {
    calls.push({ path, options });
    if (path === '/api/admin/policy-settings') return { global: { enforcement_mode: 'shadow', fail_mode: 'open', hit_retention_days: 90, default_timezone: 'UTC', allowlist_dimensions: ['models'], notify_admins: true, notify_member: false, kill_switch: false }, team: { team_id: 4 } };
    return {};
  };
  const page = pageById('admin-policy-settings', true);
  const result = await page.load(api);
  const edit = result.actions.find(action => action.label === '编辑策略设置');
  let confirmation;
  await edit.run({
    form: async (_title, fields) => Object.fromEntries(fields.map(field => [field.name, field.name.startsWith('dimension_') ? field.name === 'dimension_models' : field.type === 'boolean' ? field.value : field.value])),
    confirm: async (_title, message) => { confirmation = message; return true; },
    notify() {}, refresh: async () => {},
  });
  const write = calls.find(call => call.path === '/api/admin/policy-settings' && call.options.method === 'PUT');
  assert.equal(write.options.body.team_id, null);
  assert.deepEqual(write.options.body.allowlist_dimensions, ['models']);
  assert.equal(write.options.body.enforcement_mode, 'shadow');
  assert.ok(confirmation.includes('未匹配 allow'));
});

test('policy client page creates deny policies and exposes template action', async () => {
  const calls = [];
  const api = async (path, options = {}) => { calls.push({ path, options }); return { items: [{ label: 'Claude Code', request_source: 'claude_code', requests: 10, tokens: 100, hits: 2, blocked: 1 }] }; };
  const result = await pageById('admin-policy-clients', true).load(api);
  assert.equal(calls[0].path, '/api/admin/policy-clients');
  assert.ok(result.sections[0].rows[0].label.includes('Claude Code'));
  assert.ok(result.actions.some(action => action.label === '从策略模板创建'));
  let formTitle = '';
  await result.sections[0].rows[0].run({
    choose: async () => 'deny',
    form: async (title, fields) => { formTitle = title; return Object.fromEntries(fields.map(field => [field.name, field.name === 'scope_type' ? 'global' : ''])); },
    confirm: async () => true,
    notify() {}, refresh: async () => {},
  });
  assert.match(formTitle, /禁止客户端/);
  const write = calls.find(call => call.path === '/api/admin/policies' && call.options.method === 'POST');
  assert.equal(write.options.body.scope_type, 'global');
  assert.deepEqual(write.options.body.conditions, { clients: ['claude_code'] });
  assert.equal(write.options.body.effect, 'deny');
});

test('policy member single offboarding requires confirmation and posts the reason', async () => {
  const calls = [];
  const api = async (path, options = {}) => { calls.push({ path, options }); if (path === '/api/admin/policy-members') return { page: 1, total: 1, items: [{ id: 7, username: 'alice', policy_count: 0 }] }; return { success: true, disabled_keys: 3 }; };
  const result = await pageById('admin-policy-members').load(api);
  const row = result.sections[0].rows[0];
  await row.run({ choose: async () => 'offboard', ask: async () => '离职', confirm: async () => false });
  assert.equal(calls.some(call => call.path.endsWith('/offboard')), false);
  await row.run({ choose: async () => 'offboard', ask: async () => '离职', confirm: async () => true, notify() {}, refresh: async () => {} });
  const write = calls.find(call => call.path === '/api/admin/policy-members/7/offboard');
  assert.deepEqual(write.options.body, { reason: '离职' });
});

test('policy version history rolls back through the web endpoint after confirmation', async () => {
  const calls = [];
  const api = async (path, options = {}) => {
    calls.push({ path, options });
    if (path === '/api/admin/policies') return { items: [{ id: 5, name: 'Policy Five', scope_type: 'team', effect: 'deny', action: 'block', enabled: true, status: 'published' }], total: 1, page: 1, limit: 30 };
    if (path === '/api/admin/policies/5') return { policy: { id: 5, name: 'Policy Five', scope_type: 'team', scope_id: 2, effect: 'deny', action: 'block', status: 'published', version: 3, enabled: true } };
    if (path === '/api/admin/policies/5/versions') return [{ version: 3, change_summary: 'current', created_at: '2026-11-20T00:00:00Z' }, { version: 2, change_summary: 'before edit', created_at: '2026-11-19T00:00:00Z' }];
    return {};
  };
  const result = await pageById('admin-policies').load(api);
  const queue = ['versions', '2'];
  await result.sections.find(section => section.title === '策略列表').rows[0].run({
    choose: async () => queue.shift(),
    confirm: async () => true, notify() {}, refresh: async () => {},
  });
  const write = calls.find(call => call.path === '/api/admin/policies/5/rollback/2');
  assert.equal(write.options.method, 'POST');
});

test('policy templates, JSON export and import follow the web endpoints', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-policy-test-'));
  try {
    const calls = [];
    const api = async (path, options = {}) => {
      calls.push({ path, options });
      if (path === '/api/admin/policies') return { items: [], total: 0, page: 1, limit: 30 };
      if (path === '/api/admin/policies/templates') return [{ key: 'work-hours-block', name: '工作时段禁止使用', description: '工作日拦截', scope_type: 'team' }];
      if (path === '/api/admin/policy-teams') return [{ id: 2, name: 'Team Two' }];
      if (path === '/api/admin/policy-users') return { items: [] };
      if (path === '/api/admin/policies/export') return { version: 1, exported_at: '2026-11-25T00:00:00Z', policies: [{ name: 'Exported', scope_type: 'global', effect: 'deny', action: 'block', conditions: {} }] };
      if (path === '/api/admin/policies/import') return { dry_run: options.body.dry_run, results: [{ index: 0, name: 'Imported', ok: true }] };
      return {};
    };
    const result = await pageById('admin-policies').load(api);
    await result.actions.find(action => action.label === '从模板创建策略').run({
      choose: async title => ({ '选择策略模板': 'work-hours-block', '选择策略作用域': 'team', '选择团队': '2' })[title] ?? null,
      ask: async () => '模板策略',
      confirm: async () => true, notify() {}, refresh: async () => {},
    });
    const templateCall = calls.find(call => call.path === '/api/admin/policies/from-template');
    assert.deepEqual(templateCall.options.body, { key: 'work-hours-block', name: '模板策略', scope_type: 'team', scope_id: 2 });
    const exportPath = path.join(directory, 'policies.json');
    await result.actions.find(action => action.label === '导出策略 JSON').run({
      ask: async () => exportPath, confirm: async () => true, notify() {}, refresh: async () => {},
    });
    const exported = JSON.parse(fs.readFileSync(exportPath, 'utf8'));
    assert.equal(exported.policies[0].name, 'Exported');
    const importPath = path.join(directory, 'import.json');
    fs.writeFileSync(importPath, JSON.stringify({ policies: [{ name: 'Imported', scope_type: 'global', effect: 'deny', action: 'block', conditions: {} }] }));
    await result.actions.find(action => action.label === '从 JSON 导入策略').run({
      ask: async () => importPath, confirm: async () => true, show: async () => {}, notify() {}, refresh: async () => {},
    });
    const imports = calls.filter(call => call.path === '/api/admin/policies/import');
    assert.deepEqual(imports.map(call => call.options.body.dry_run), [true, false]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('policy hit detail reads the full hit record from the web endpoint', async () => {
  const calls = [];
  const api = async (path, options = {}) => {
    calls.push({ path, options });
    if (path === '/api/admin/policy-hits') return { total: 1, items: [{ id: 7, policy_name: 'Policy Seven', user_id: 9 }] };
    if (path === '/api/admin/policy-hits/7') return { id: 7, policy_name: 'Policy Seven', policy_version: 2, effect: 'deny', action: 'block', decision: 'block', scope_type: 'team', scope_id: 2, user_id: 9, username: 'alice', request_source: 'codex', request_semantics: 'chat', protocol: 'openai', requested_model: 'model-a', resolved_model: 'model-b', provider_id: 'p1', ip: '127.0.0.1', method: 'POST', path: '/v1/chat', status_code: 403, reason: 'matched', matched_conditions: { clients: ['codex'] }, metadata: { route: 'gateway' }, eval_ms: 3, request_id: 'req-1', created_at: '2026-11-25T00:00:00Z' };
    if (path === '/api/admin/policy-clients') return { items: [] };
    return {};
  };
  const data = await pageById('admin-policy-hits').load(api);
  let detail = '';
  await data.sections[0].rows[0].run({ choose: async () => 'detail', show: async (_title, body) => { detail = body; } });
  assert.match(detail, /v2/);
  assert.match(detail, /匹配条件：\{"clients":\["codex"\]\}/);
  assert.match(detail, /请求编号：req-1/);
  assert.match(detail, /POST \/v1\/chat/);
  assert.ok(calls.some(call => call.path === '/api/admin/policy-hits/7'));
});

test('policy groups support create, edit and delete through web endpoints', async () => {
  const calls = [];
  let groups = [{ id: 3, name: 'Group A', description: 'first', policy_count: 2 }];
  const api = async (path, options = {}) => {
    calls.push({ path, options });
    if (path === '/api/admin/policies') return { items: [], total: 0, page: 1, limit: 30 };
    if (path === '/api/admin/policy-groups' && options.method === 'POST') { groups = [...groups, { id: 4, name: options.body.name, description: options.body.description, policy_count: 0 }]; return groups.at(-1); }
    if (path === '/api/admin/policy-groups') return groups;
    return {};
  };
  const result = await pageById('admin-policies').load(api);
  const action = result.actions.find(item => item.label === '策略分组管理');
  const createAnswers = { '策略分组管理': ['create', 'done'] };
  await action.run({ choose: async title => createAnswers[title]?.shift() ?? null, form: async () => ({ name: 'Group B', description: 'second' }), confirm: async () => true, notify() {}, refresh: async () => {} });
  const createCall = calls.find(call => call.path === '/api/admin/policy-groups' && call.options.method === 'POST');
  assert.deepEqual(createCall.options.body, { name: 'Group B', description: 'second', team_id: null });
  const editAnswers = { '策略分组管理': ['edit', 'done'], '选择要编辑的分组': [3] };
  await action.run({ choose: async title => editAnswers[title]?.shift() ?? null, form: async () => ({ name: 'Group A2', description: 'updated' }), confirm: async () => true, notify() {}, refresh: async () => {} });
  assert.deepEqual(calls.find(call => call.path === '/api/admin/policy-groups/3' && call.options.method === 'PUT').options.body, { name: 'Group A2', description: 'updated' });
  const deleteAnswers = { '策略分组管理': ['delete', 'done'], '选择要删除的分组': [3] };
  await action.run({ choose: async title => deleteAnswers[title]?.shift() ?? null, confirm: async () => true, notify() {}, refresh: async () => {} });
  assert.ok(calls.some(call => call.path === '/api/admin/policy-groups/3' && call.options.method === 'DELETE'));
});

test('policy notifications exposes global login events', async () => {
  const calls = [];
  const api = async (path, options = {}) => {
    calls.push({ path, options });
    if (path === '/api/admin/policy-channels' || path === '/api/admin/policy-alert-rules') return [];
    if (path === '/api/admin/policies/analytics') return {};
    if (path === '/api/admin/policy-login-events') return [{ created_at: '2026-11-25T00:00:00Z', username: 'alice', method: 'password', success: true, mfa: false, ip: '127.0.0.1' }];
    return {};
  };
  const data = await pageById('admin-policy-notifications').load(api);
  let body = '';
  await data.actions.find(action => action.label === '查看全局登录事件').run({ show: async (_title, content) => { body = content; } });
  assert.match(body, /alice/);
  assert.match(body, /成功/);
  assert.equal(calls.find(call => call.path === '/api/admin/policy-login-events').options.query.limit, 100);
});

test('new policy form keeps status and group selectors', async () => {
  const calls = [];
  const api = async (path, options = {}) => {
    calls.push({ path, options });
    if (path === '/api/admin/policies' && options.method === 'POST') return { id: 9 };
    if (path === '/api/admin/policies') return { items: [], total: 0, page: 1, limit: 30 };
    if (path === '/api/admin/policy-teams') return [{ id: 2, name: 'Team Two' }];
    if (path === '/api/admin/policy-groups') return [{ id: 3, name: 'Group Three', policy_count: 0 }];
    if (path === '/api/admin/policy-users') return { items: [] };
    return {};
  };
  const data = await pageById('admin-policies').load(api);
  let fields;
  await data.actions.find(action => action.label === '新建策略').run({
    choose: async title => ({ '选择策略作用域': 'team', '选择团队': '2' })[title] ?? null,
    form: async (_title, spec) => {
      fields = spec;
      return Object.fromEntries(spec.map(field => [field.name, field.name === 'status' ? 'draft' : field.name === 'group_id' ? '3' : field.type === 'boolean' ? true : String(field.value ?? '')]));
    },
    confirm: async () => true, notify() {}, refresh: async () => {},
  });
  assert.ok(fields.some(field => field.name === 'status'));
  const write = calls.find(call => call.path === '/api/admin/policies' && call.options.method === 'POST');
  assert.equal(write.options.body.status, 'draft');
  assert.equal(write.options.body.group_id, 3);
});
