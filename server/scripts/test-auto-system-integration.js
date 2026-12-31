'use strict';

// 自动系统接口/模型库/Key 绑定//v1/models/网关可用性集成测试（独立 PostgreSQL）。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');

let cluster;
let pool;
let server;
let base;
let userId;
let teamId;
let autoRef;
let fastRef;
let thriftyRef;
let comboRef;
let autoShortcutId;
let keyId;
let manualRef;

async function listen(app) {
  return new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
}

async function req(path, { method = 'GET', headers = {}, body } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  const text = await response.text();
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: response.status, body: data };
}

before(async () => {
  cluster = createIsolatedPostgres('auto-system');
  const connection = cluster.connection;
  for (const key of Object.keys(process.env)) {
    if (/^(CR(?:W)?_|DATABASE_URL$|PG(HOST|PORT|USER|PASSWORD|DATABASE)$)/.test(key)) delete process.env[key];
  }
  Object.assign(process.env, {
    CR_DB_HOST: connection.host, CR_DB_PORT: String(connection.port), CR_DB_NAME: connection.database,
    CR_DB_USER: connection.user, CR_DB_PASSWORD: connection.password, CR_RUNTIME: 'server',
  });
  const { initDatabase } = require('./init-db');
  await initDatabase();
  const dbModule = require('../models/database');
  pool = dbModule.pool;
  await require('../utils/shortcut-schema').ensureShortcutSchema(pool);
  await pool.query('ALTER TABLE providers ADD COLUMN IF NOT EXISTS models_dev_provider_id TEXT');
  await pool.query('ALTER TABLE usage_records ADD COLUMN IF NOT EXISTS plugin_meta JSONB');
  const mig = require('../db/migrations');
  for (const name of [
    'ensureUserModelLibraryOrderTables', 'ensureUserModelLibraryHiddenTables', 'ensureUserModelLibraryStarredTables',
    'ensureModelsBenchmarkRankingsColumn', 'ensureModelsAliasColumn', 'ensureModelsSeriesColumn', 'ensureSeriesTable',
    'ensureModelsPricingFields', 'ensureModelsThinkingFields', 'ensureModelsUpstreamIdColumn', 'ensureModelsCacheMultiplierColumn',
    'ensureModelTestResultsTable', 'ensureBillingRatesSchema', 'ensureApiKeyModelsTable', 'ensureApiKeyHarnessModelsTable',
    'ensureApiKeyRequestModelBindingsTable', 'ensureProviderTagsTables', 'ensureProviderNotes', 'ensureModelCreatedBy',
    'ensureModelsContextWindowColumn', 'ensureModelPerformanceSchema',
  ]) {
    if (typeof mig[name] === 'function') {
      try { await mig[name](); } catch (error) { console.warn('migration skipped', name, error.message); }
    }
  }
  await require('../utils/shortcut-schema').ensureShortcutSchema(pool);
  if (!pool.end) pool.end = () => Promise.resolve();

  // Seed user/team/providers/models/usage
  const user = (await pool.query("INSERT INTO users (username, email_verified) VALUES ('auto-user', TRUE) RETURNING id")).rows[0];
  userId = user.id;
  const team = (await pool.query("INSERT INTO teams (name, is_personal, is_default) VALUES ('个人', TRUE, TRUE) RETURNING id")).rows[0];
  teamId = team.id;
  await pool.query('INSERT INTO user_teams (user_id, team_id) VALUES ($1, $2)', [userId, teamId]);
  await pool.query(`
    INSERT INTO providers (id, name, base_url, enabled, billing_kind) VALUES
    ('p1','Plan','https://p1.example/v1',TRUE,'plan'), ('p2','Payg','https://p2.example/v1',TRUE,'payg')
  `);
  await pool.query(`
    INSERT INTO models (id, name, provider, upstream_model_id, enabled, output_price_per_1k_tokens, release_date, reasoning, supports_images)
    VALUES
      ('m1','Alpha Pro','p1','alpha-pro',TRUE,0.01,'2026-06-01',TRUE,TRUE),
      ('m2','Beta Fast','p2','beta-fast',TRUE,0.001,'2026-03-01',FALSE,FALSE),
      ('m3','Gamma','p2','gamma',TRUE,0.002,'2025-01-01',FALSE,FALSE),
      ('judge','Zeta Judge','p2','zeta-judge',TRUE,0.0002,'2024-01-01',FALSE,FALSE)
  `);
  await pool.query(`
    INSERT INTO team_models (team_id, model_id, enabled)
    SELECT $1, id, TRUE FROM models
  `, [teamId]);
  for (const [model, count, tokens] of [['m1', 5, 500], ['m2', 3, 300], ['m3', 1, 100]]) {
    for (let i = 0; i < count; i += 1) {
      await pool.query(
        "INSERT INTO usage_records (user_id, model_id, tokens_used, request_type, created_at) VALUES ($1,$2,$3,'chat',NOW() - INTERVAL '1 hour')",
        [userId, model, Math.ceil(tokens / count)]
      );
    }
  }
  // API Key
  const key = (await pool.query(
    "INSERT INTO api_keys (user_id, key_value, key_hash, name, enabled, current_model_id, permissions) VALUES ($1,'sk-auto','hash-auto','auto-key',TRUE,'m1','[\"gateway.chat\"]'::jsonb) RETURNING id",
    [userId]
  )).rows[0];
  keyId = key.id;

  // 自动组（真实服务）
  const autoGroup = require('../utils/auto-group');
  const state = await autoGroup.refreshAutoGroup(pool, userId, { force: true });
  assert.equal(state.status, 'ready');
  autoRef = state.ref;
  autoShortcutId = autoGroup.autoShortcutId(userId);
  fastRef = `virtual/${autoGroup.autoShortcutId(userId, 'fast')}`;
  thriftyRef = `virtual/${autoGroup.autoShortcutId(userId, 'thrifty')}`;
  comboRef = `virtual/${autoGroup.autoShortcutId(userId, 'combo')}`;
  // 手动虚拟模型，用于验证 __virtual__ 分组不混入自动组
  await pool.query(
    `INSERT INTO shortcuts (id, user_id, name, description, enabled, config, managed_by)
     VALUES ('manual-route', $1, '手动组', 'manual', TRUE, '{"version":1,"variables":{},"actions":[{"id":"route","type":"route","config":{"routing":"order","members":[{"model_id":"m1","enabled":true,"weight":1}],"rules":[],"classifier":"","template":""}}],"output":{}}'::jsonb, 'user')`,
    [userId]
  );
  await pool.query(
    `INSERT INTO shortcut_triggers (id, shortcut_id, type, enabled, config)
     VALUES ('manual-vm', 'manual-route', 'virtual_model', TRUE, '{"name":"手动组","description":"manual"}'::jsonb)`
  );
  manualRef = 'virtual/manual-route';

  // 路由/中间件：真实用户路由 + 真实 /v1 api 路由，仅替换 session/OAuth 身份。
  const oauth = require('../middleware/oauth-bearer');
  oauth.oauthBearer = (request, _res, next) => {
    const bindAuto = request.headers['x-test-bind-auto'] === '1';
    const bindModel = String(request.headers['x-test-bind-model'] || '').trim();
    const model = bindModel || (bindAuto ? autoRef : 'm1');
    request.apiUser = {
      userId,
      keyId,
      username: 'auto-user',
      teamId,
      balance: 100,
      permissions: ['gateway.chat'],
      currentModelId: model,
      modelQueue: [model],
      harnessModels: {},
      requestModelBindings: [],
      fusionEnabled: false,
      signature: { enabled: false, template: '' },
      injectPrompt: '',
    };
    next();
  };
  const app = express();
  app.use(express.json());
  const sessionStub = (request, _res, next) => {
    request.session = { user: { id: userId, username: 'auto-user', isAdmin: false } };
    next();
  };
  app.use('/api/user', sessionStub,
    require('../routes/user/library'),
    require('../routes/user/keys-models'),
    require('../routes/user/auto-system'),
    require('../routes/user/shortcuts').router);
  app.use('/v1', require('../routes/api'));
  server = await listen(app);
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  try { await require('../models/database').pool.end(); } catch (_) {}
  cluster.stop();
});

test('模型库：自动系统独立分组，虚拟模型分组不混入自动组', async () => {
  const res = await req('/api/user/model-library');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const team = res.body.teams.find(t => t.team_id === teamId);
  assert.ok(team);
  const autoProvider = team.providers.find(p => p.provider_id === '__auto__');
  const virtualProvider = team.providers.find(p => p.provider_id === '__virtual__');
  assert.ok(autoProvider, '自动系统分组存在');
  assert.equal(autoProvider.provider_name, '自动系统');
  assert.equal(autoProvider.is_auto_system, true);
  assert.equal(autoProvider.auto_system.status, 'ready');
  assert.ok(autoProvider.auto_system.groups.length >= 4);
  assert.equal(autoProvider.auto_system.variants.main.status, 'ready');
  assert.equal(autoProvider.auto_system.variants.fast.status, 'ready');
  assert.equal(autoProvider.auto_system.variants.thrifty.status, 'ready');
  assert.equal(autoProvider.auto_system.variants.combo.status, 'empty');
  assert.ok(autoProvider.models.length >= 3, '除基础自动组合外还应有动态生成的常用组合');
  const baseNames = autoProvider.models.map(m => m.name);
  for (const n of ['自动组合', '自动组合·极速', '自动组合·省钱']) assert.ok(baseNames.includes(n), `模型库包含 ${n}`);
  assert.ok(autoProvider.models.some(m => m.name.startsWith('常用组合·')), '模型库包含常用组合模板卡片');
  assert.ok(autoProvider.models.some(m => m.model_id === autoRef && m.auto_variant === 'main'));
  assert.ok(autoProvider.models.some(m => m.model_id === fastRef && m.auto_variant === 'fast'));
  assert.ok(autoProvider.models.some(m => m.model_id === thriftyRef && m.auto_variant === 'thrifty'));
  assert.equal(autoProvider.models.find(m => m.model_id === fastRef).auto_system.variant, 'fast');
  assert.equal(autoProvider.models.find(m => m.model_id === thriftyRef).auto_system.variant, 'thrifty');
  assert.deepEqual(autoProvider.auto_system.members.map(m => m.model_id), ['m1', 'm2', 'm3']);
  assert.ok(virtualProvider, '手动虚拟模型分组存在');
  assert.deepEqual(virtualProvider.models.map(m => m.model_id), [manualRef]);
  assert.ok(!virtualProvider.models.some(m => m.model_id === autoRef));
  assert.ok(!virtualProvider.models.some(m => m.model_id === fastRef));

  const autoModels = await req(`/api/user/team/${teamId}/provider/__auto__/models`);
  assert.equal(autoModels.status, 200);
  assert.equal(autoModels.body.provider_name, '自动系统');
  assert.equal(autoModels.body.models.length, autoProvider.models.length);
  assert.ok(autoModels.body.models.some(m => m.model_id === autoRef));
  assert.ok(autoModels.body.models.some(m => m.model_id === fastRef));
  assert.ok(autoModels.body.models.some(m => m.model_id === thriftyRef));
  const paged = await req(`/api/user/team/${teamId}/provider/__auto__/models?page=1&limit=2`);
  assert.equal(paged.status, 200);
  assert.equal(paged.body.models.length, 2);
  assert.equal(paged.body.pagination.total, autoProvider.models.length);
  assert.equal(paged.body.pagination.has_next, true);
});

test('API Key 绑定选择器包含自动组合，可绑定到队列/客户端/请求名', async () => {
  const beforeModels = await req(`/api/user/api-keys/${keyId}/models`);
  assert.equal(beforeModels.status, 200);
  const autoOption = beforeModels.body.models.find(m => m.id === autoRef);
  assert.ok(autoOption, '可绑定选项中包含自动组合');
  assert.equal(autoOption.provider_name, '自动系统');
  assert.equal(autoOption.is_auto_system, true);
  const fastOption = beforeModels.body.models.find(m => m.id === fastRef);
  assert.ok(fastOption, '可绑定选项中包含自动组合·极速');
  assert.equal(fastOption.provider_name, '自动系统');
  assert.equal(fastOption.is_auto_system, true);
  assert.equal(fastOption.auto_variant, 'fast');
  const thriftyOption = beforeModels.body.models.find(m => m.id === thriftyRef);
  assert.ok(thriftyOption, '可绑定选项中包含自动组合·省钱');
  assert.equal(thriftyOption.auto_variant, 'thrifty');

  const putQueue = await req(`/api/user/api-keys/${keyId}/models`, {
    method: 'PUT', body: { modelIds: [autoRef, 'm1'] },
  });
  assert.equal(putQueue.status, 200, JSON.stringify(putQueue.body));
  assert.equal(putQueue.body.current_model_id, autoRef);

  const putHarness = await req(`/api/user/api-keys/${keyId}/harness-models`, {
    method: 'PUT', body: { harness: 'codex', modelId: autoRef },
  });
  assert.equal(putHarness.status, 200, JSON.stringify(putHarness.body));
  assert.equal(putHarness.body.model_id, autoRef);

  const putBindings = await req(`/api/user/api-keys/${keyId}/request-model-bindings`, {
    method: 'PUT', body: { bindings: [{ requestModelName: 'auto-fast', modelId: autoRef }] },
  });
  assert.equal(putBindings.status, 200, JSON.stringify(putBindings.body || {}));
  const bindings = await req(`/api/user/api-keys/${keyId}/request-model-bindings`);
  assert.equal(bindings.status, 200);
  assert.ok(bindings.body.models.some(m => m.id === autoRef));
  const binding = bindings.body.bindings.find(b => b.request_model_name === 'auto-fast');
  assert.ok(binding);
  assert.equal(binding.provider_name, '自动系统');

  const putVariantBindings = await req(`/api/user/api-keys/${keyId}/request-model-bindings`, {
    method: 'PUT', body: { bindings: [
      { requestModelName: 'auto-fast', modelId: autoRef },
      { requestModelName: 'auto-fast-variant', modelId: fastRef },
      { requestModelName: 'auto-thrifty-variant', modelId: thriftyRef },
    ] },
  });
  assert.equal(putVariantBindings.status, 200, JSON.stringify(putVariantBindings.body || {}));
  const variantBindings = await req(`/api/user/api-keys/${keyId}/request-model-bindings`);
  assert.equal(variantBindings.status, 200);
  assert.ok(variantBindings.body.models.some(m => m.id === fastRef));
  assert.ok(variantBindings.body.models.some(m => m.id === thriftyRef));
  assert.equal(variantBindings.body.bindings.find(b => b.request_model_name === 'auto-fast-variant').provider_name, '自动系统');
});

test('/v1/models 默认列表不因自动组合变化；绑定后按 Key 既有发现逻辑出现', async () => {
  const normal = await req('/v1/models', { headers: { 'x-test-bind-auto': '0' } });
  assert.equal(normal.status, 200, JSON.stringify(normal.body));
  assert.ok(!normal.body.data.some(m => m.id === autoRef), '默认列表不自动出现自动组合');
  const bound = await req('/v1/models', { headers: { 'x-test-bind-auto': '1' } });
  assert.equal(bound.status, 200);
  assert.ok(bound.body.data.some(m => m.id === autoRef), '绑定到 Key 后按现有逻辑可见');
});

test('自动系统接口：偏好不覆盖、刷新、复制、关闭与重新开启', async () => {
  const get1 = await req('/api/user/auto-system');
  assert.equal(get1.status, 200);
  assert.equal(get1.body.auto_system.status, 'ready');
  assert.ok(get1.body.auto_system.groups.length >= 4);

  const patchedVariant = await req('/api/user/auto-system', {
    method: 'PATCH', body: { variant: 'fast', strategy: 'rotate', stays: false },
  });
  assert.equal(patchedVariant.status, 200);
  assert.equal(patchedVariant.body.auto_system.variants.fast.preferences.strategy, 'rotate');
  assert.equal(patchedVariant.body.auto_system.variants.fast.preferences.stays, false);
  assert.equal(patchedVariant.body.auto_system.preferences.strategy, 'weighted');
  const fastRow = (await pool.query('SELECT config FROM shortcuts WHERE id = $1', [`${autoShortcutId}-fast`])).rows[0];
  assert.equal(fastRow.config.actions[0].config.routing, 'rotate');
  assert.equal(fastRow.config.actions[0].config.stays, 'off');

  const patched = await req('/api/user/auto-system', {
    method: 'PATCH', body: { strategy: 'order', rules_enabled: false, stays: false },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.auto_system.preferences.strategy, 'order');
  assert.equal(patched.body.auto_system.preferences.rules_enabled, false);
  assert.equal(patched.body.auto_system.preferences.stays, false);
  const row = (await pool.query('SELECT config FROM shortcuts WHERE id = $1', [autoShortcutId])).rows[0];
  assert.equal(row.config.actions[0].config.routing, 'order');
  assert.equal(row.config.actions[0].config.stays, 'off');

  const refreshed = await req('/api/user/auto-system/refresh', { method: 'POST' });
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.body.auto_system.preferences.strategy, 'order');
  assert.equal(refreshed.body.auto_system.preferences.rules_enabled, false);

  const copied = await req('/api/user/auto-system/copy', { method: 'POST' });
  assert.equal(copied.status, 200, JSON.stringify(copied.body));
  assert.ok(copied.body.id);
  assert.ok(copied.body.ref.startsWith('virtual/'));
  const copiedRow = (await pool.query('SELECT managed_by FROM shortcuts WHERE id = $1', [copied.body.id])).rows[0];
  assert.equal(copiedRow.managed_by, 'user');

  const copiedVariant = await req('/api/user/auto-system/copy', {
    method: 'POST', body: { variant: 'fast' },
  });
  assert.equal(copiedVariant.status, 200, JSON.stringify(copiedVariant.body));
  assert.equal(copiedVariant.body.variant, 'fast');
  assert.equal(copiedVariant.body.name, '自动组合·极速（副本）');

  // 系统托管快捷指令不被普通列表/编辑/删除覆盖（含带后缀变体）
  const list = await req('/api/user/shortcuts');
  assert.equal(list.status, 200);
  assert.ok(!list.body.shortcuts.some(s => s.id === autoShortcutId));
  assert.ok(!list.body.shortcuts.some(s => s.id === `${autoShortcutId}-fast`));
  assert.ok(list.body.shortcuts.some(s => s.id === copied.body.id));
  const edit = await req(`/api/user/shortcuts/${autoShortcutId}`, { method: 'PUT', body: { name: '篡改' } });
  assert.equal(edit.status, 409);
  const del = await req(`/api/user/shortcuts/${autoShortcutId}`, { method: 'DELETE' });
  assert.equal(del.status, 409);
  const editVariant = await req(`/api/user/shortcuts/${autoShortcutId}-fast`, { method: 'PUT', body: { name: '篡改' } });
  assert.equal(editVariant.status, 409);
  const delVariant = await req(`/api/user/shortcuts/${autoShortcutId}-fast`, { method: 'DELETE' });
  assert.equal(delVariant.status, 409);

  // 将 Key 当前模型切到带后缀的极速变体，验证关闭后的网关不可用判断
  const putFastQueue = await req(`/api/user/api-keys/${keyId}/models`, {
    method: 'PUT', body: { modelIds: [fastRef, 'm1'] },
  });
  assert.equal(putFastQueue.status, 200, JSON.stringify(putFastQueue.body));
  assert.equal(putFastQueue.body.current_model_id, fastRef);

  // 关闭：模型库与绑定选择器隐藏
  const off = await req('/api/user/auto-system', { method: 'PATCH', body: { enabled: false } });
  assert.equal(off.status, 200);
  assert.equal(off.body.auto_system.enabled, false);
  assert.equal(off.body.auto_system.variants.fast.status, 'disabled');
  const libOff = await req('/api/user/model-library');
  const teamOff = libOff.body.teams.find(t => t.team_id === teamId);
  assert.ok(!teamOff.providers.some(p => p.provider_id === '__auto__'));
  const keyModelsOff = await req(`/api/user/api-keys/${keyId}/models`);
  assert.ok(!keyModelsOff.body.models.some(m => m.id === autoRef));
  assert.ok(!keyModelsOff.body.models.some(m => m.id === fastRef));
  assert.ok(!keyModelsOff.body.models.some(m => m.id === thriftyRef));
  // 已绑定带后缀变体的 Key 调用返回明确不可用错误（真实 /v1/chat/completions 在鉴权阶段拦截）
  const chatOff = await req('/v1/chat/completions', {
    method: 'POST',
    headers: { 'x-test-bind-model': fastRef },
    body: { model: fastRef, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(chatOff.status, 403);
  assert.equal(chatOff.body.error.code, 'auto_system_unavailable');

  // 重新开启恢复
  const on = await req('/api/user/auto-system', { method: 'PATCH', body: { enabled: true } });
  assert.equal(on.status, 200);
  assert.equal(on.body.auto_system.status, 'ready');
  assert.equal(on.body.auto_system.variants.fast.status, 'ready');
  const libOn = await req('/api/user/model-library');
  assert.ok(libOn.body.teams.find(t => t.team_id === teamId).providers.some(p => p.provider_id === '__auto__'));
  const restoreQueue = await req(`/api/user/api-keys/${keyId}/models`, {
    method: 'PUT', body: { modelIds: [autoRef, 'm1'] },
  });
  assert.equal(restoreQueue.status, 200, JSON.stringify(restoreQueue.body));
});

test('绑定后通过现有虚拟模型路由动作展开成员并保留回退队列', async () => {
  const { loadShortcutWithTriggers } = require('../utils/shortcut-triggers');
  const { groupFromRow, expandRoute } = require('../utils/shortcut-route-engine');
  const shortcut = await loadShortcutWithTriggers(pool, autoShortcutId, { userId });
  assert.ok(shortcut);
  const action = shortcut.config.actions[0].config;
  const group = groupFromRow({
    id: shortcut.id, user_id: userId, name: shortcut.name, enabled: true,
    routing: action.routing, members: action.members, rules: action.rules,
    classifier: action.classifier, template: action.template, stays: action.stays,
  });
  const expanded = await expandRoute({
    db: pool, group, userId, requestBody: { messages: [{ role: 'user', content: 'hello' }] },
    apiKeyId: keyId, sessionKey: 'auto-int-session',
  });
  assert.deepEqual(expanded.members, ['m1', 'm2', 'm3']);
  assert.equal(expanded.meta.strategy, 'order');

  const fastShortcut = await loadShortcutWithTriggers(pool, `${autoShortcutId}-fast`, { userId });
  assert.ok(fastShortcut);
  const fastAction = fastShortcut.config.actions[0].config;
  const fastGroup = groupFromRow({
    id: fastShortcut.id, user_id: userId, name: fastShortcut.name, enabled: true,
    routing: fastAction.routing, members: fastAction.members, rules: fastAction.rules,
    classifier: fastAction.classifier, template: fastAction.template, stays: fastAction.stays,
  });
  const fastExpanded = await expandRoute({
    db: pool, group: fastGroup, userId, requestBody: { messages: [{ role: 'user', content: 'hello' }] },
    apiKeyId: keyId, sessionKey: 'auto-fast-session',
  });
  assert.deepEqual([...fastExpanded.members].sort(), ['m1', 'm2', 'm3']);
  assert.equal(fastExpanded.meta.strategy, 'rotate');
});

test('用户没有个人 Team 时，自动系统仍出现在其可用 Team 中', async () => {
  await pool.query('UPDATE teams SET is_personal = FALSE WHERE id = $1', [teamId]);
  try {
    const lib = await req('/api/user/model-library');
    assert.equal(lib.status, 200, JSON.stringify(lib.body));
    const team = lib.body.teams.find(t => t.team_id === teamId);
    const autoProvider = team.providers.find(p => p.provider_id === '__auto__');
    assert.ok(autoProvider, '无个人 Team 时仍注入自动系统');
    assert.ok(autoProvider.models.length >= 3);
    const models = await req(`/api/user/team/${teamId}/provider/__auto__/models`);
    assert.equal(models.status, 200);
    assert.equal(models.body.models.length, autoProvider.models.length);
  } finally {
    await pool.query('UPDATE teams SET is_personal = TRUE WHERE id = $1', [teamId]);
  }
});

test('最近使用的自建组合生成「自动组合·最近组合」并出现在模型库与 Key 绑定中', async () => {
  await pool.query(
    `INSERT INTO shortcuts (id, user_id, name, description, enabled, config, draft, managed_by)
     VALUES ('combo-manual', $1, '常用手工组合', 'manual', TRUE, $2::jsonb, FALSE, 'user')
     ON CONFLICT (id) DO NOTHING`,
    [userId, JSON.stringify({
      version: 1,
      variables: {},
      actions: [{
        id: 'route', type: 'route',
        config: {
          routing: 'weighted',
          members: [{ model_id: 'm1', enabled: true, weight: 1 }, { model_id: 'm2', enabled: true, weight: 1 }],
          rules: [], classifier: '', template: '', stays: 'off',
        },
      }],
      output: {},
    })]
  );
  await pool.query(
    `INSERT INTO shortcut_triggers (id, shortcut_id, type, enabled, config)
     VALUES ('combo-manual-vm', 'combo-manual', 'virtual_model', TRUE, '{"name":"常用手工组合","description":"manual"}'::jsonb)
     ON CONFLICT (id) DO NOTHING`
  );
  for (let i = 0; i < 4; i += 1) {
    await pool.query(
      `INSERT INTO usage_records (user_id, model_id, tokens_used, request_type, created_at, plugin_meta)
       VALUES ($1, $2, 100, 'chat', NOW() - INTERVAL '1 hour', $3::jsonb)`,
      [userId, i % 2 === 0 ? 'm1' : 'm2', JSON.stringify({ shortcut: { shortcut_id: 'combo-manual' } })]
    );
  }

  const refreshed = await req('/api/user/auto-system/refresh', { method: 'POST' });
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
  assert.equal(refreshed.body.auto_system.variants.combo.status, 'ready');
  const lib = await req('/api/user/model-library');
  assert.equal(lib.status, 200, JSON.stringify(lib.body));
  const team = lib.body.teams.find(t => t.team_id === teamId);
  const autoProvider = team.providers.find(p => p.provider_id === '__auto__');
  assert.ok(autoProvider);
  assert.ok(autoProvider.models.length >= 4);
  const comboModel = autoProvider.models.find(m => m.model_id === comboRef);
  assert.ok(comboModel, '模型库包含自动组合·最近组合');
  assert.equal(comboModel.name, '自动组合·最近组合');
  assert.equal(comboModel.auto_variant, 'combo');
  assert.equal(comboModel.auto_system.status, 'ready');
  assert.deepEqual(comboModel.auto_system.members.map(m => m.model_id).sort(), ['m1', 'm2']);
  assert.ok(autoProvider.auto_system.variants.combo.callable);

  const keyModels = await req(`/api/user/api-keys/${keyId}/models`);
  assert.equal(keyModels.status, 200);
  const comboOption = keyModels.body.models.find(m => m.id === comboRef);
  assert.ok(comboOption, 'Key 绑定选择器包含自动组合·最近组合');
  assert.equal(comboOption.auto_variant, 'combo');
  assert.equal(comboOption.is_auto_system, true);
});

test('合并的模型组：跨供应商同款模型出现在模型库与 Key 绑定中，支持单独调策略与复制', async () => {
  await pool.query(`
    INSERT INTO models (id, name, provider, upstream_model_id, enabled, output_price_per_1k_tokens, release_date, reasoning, supports_images)
    VALUES
      ('cs-p1', 'Claude Sonnet 4.6', 'p1', 'claude-sonnet-4.6', TRUE, 0.006, '2026-08-01', TRUE, TRUE),
      ('cs-p2', 'Claude Sonnet 4.6', 'p2', 'anthropic/claude-sonnet-4-6-20260215', TRUE, 0.007, '2026-08-01', TRUE, TRUE)
    ON CONFLICT (id) DO NOTHING
  `);
  await pool.query("INSERT INTO team_models (team_id, model_id, enabled) VALUES ($1, 'cs-p1', TRUE), ($1, 'cs-p2', TRUE) ON CONFLICT DO NOTHING", [teamId]);
  for (let i = 0; i < 6; i += 1) {
    await pool.query(
      "INSERT INTO usage_records (user_id, model_id, tokens_used, request_type, created_at) VALUES ($1, $2, 100, 'chat', NOW() - INTERVAL '30 minutes')",
      [userId, 'cs-p1']
    );
  }

  const refreshed = await req('/api/user/auto-system/refresh', { method: 'POST' });
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
  const tplGroups = Object.values(refreshed.body.auto_system.variants).filter(g => g.variant.startsWith('tpl-') && g.status === 'ready');
  assert.ok(tplGroups.length >= 4, '常用组合模板组批量生成');

  const lib = await req('/api/user/model-library');
  assert.equal(lib.status, 200, JSON.stringify(lib.body));
  const autoProvider = lib.body.teams.find(t => t.team_id === teamId).providers.find(p => p.provider_id === '__auto__');
  const mergedCard = autoProvider.models.find(m => m.auto_variant?.startsWith('merge-')
    && m.auto_system.members.some(x => x.model_id === 'cs-p1')
    && m.auto_system.members.some(x => x.model_id === 'cs-p2'));
  assert.ok(mergedCard, '模型库出现包含两家供应商模型的合并卡片');
  assert.equal(mergedCard.name, '合并·Claude Sonnet 4.6');
  assert.equal(mergedCard.auto_system.status, 'ready');
  const variant = mergedCard.auto_variant;
  const mergeRef = mergedCard.model_id;

  // 与 auto_system.groups 顺序一致（常用组合在前、合并组在后）
  const groupOrder = autoProvider.auto_system.groups.map(g => g.variant);
  const cardVariants = autoProvider.models.map(m => m.auto_variant);
  const groupIndices = cardVariants.map(v => groupOrder.indexOf(v));
  assert.deepEqual(groupIndices, [...groupIndices].sort((a, b) => a - b), '自动路由卡片按分组顺序稳定排列');

  // Key 绑定选择器可选中合并组
  const keyModels = await req(`/api/user/api-keys/${keyId}/models`);
  assert.equal(keyModels.status, 200);
  const mergeOption = keyModels.body.models.find(m => m.id === mergeRef);
  assert.ok(mergeOption, 'Key 绑定选择器包含合并模型');
  assert.equal(mergeOption.is_auto_system, true);
  assert.equal(mergeOption.auto_variant, variant);

  // 单独修改合并组策略（走真实 PATCH 路由校验）
  const patched = await req('/api/user/auto-system', { method: 'PATCH', body: { variant, strategy: 'rotate' } });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(patched.body.auto_system.variants[variant].preferences.strategy, 'rotate');
  assert.equal(patched.body.auto_system.variants.main.preferences.strategy, refreshed.body.auto_system.variants.main.preferences.strategy);

  const badVariant = await req('/api/user/auto-system', { method: 'PATCH', body: { variant: 'invalid variant!!', strategy: 'rotate' } });
  assert.equal(badVariant.status, 400);

  const copied = await req('/api/user/auto-system/copy', { method: 'POST', body: { variant } });
  assert.equal(copied.status, 200, JSON.stringify(copied.body));
  assert.ok(copied.body.name.startsWith('合并·Claude Sonnet 4.6'));

  // 网关展开合并组路由：成员来自两个不同供应商的真实模型
  const shortcutId = mergeRef.startsWith('virtual/') ? mergeRef.slice('virtual/'.length) : mergeRef;
  const row = (await pool.query('SELECT id, user_id, name, enabled, config FROM shortcuts WHERE id = $1', [shortcutId])).rows[0];
  const { groupFromRow, expandRoute } = require('../utils/shortcut-route-engine');
  const routeCfg = row.config.actions.find(a => a.type === 'route').config;
  const group = groupFromRow({
    id: row.id, user_id: row.user_id, name: row.name, enabled: row.enabled,
    routing: routeCfg.routing, members: routeCfg.members, rules: routeCfg.rules || [],
    classifier: routeCfg.classifier || '', stays: routeCfg.stays,
  });
  const expanded = await expandRoute({ db: pool, group, userId, requestBody: { messages: [{ role: 'user', content: 'hi' }] } });
  assert.ok(expanded.members.includes('cs-p1') || expanded.members.includes('cs-p2'), '展开成员来自合并组模型');
  assert.ok(expanded.members.every(id => id !== 'm2' && id !== 'judge'), '合并组不路由到无关模型');
});
