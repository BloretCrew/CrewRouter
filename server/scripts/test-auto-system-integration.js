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
    request.apiUser = {
      userId,
      keyId,
      username: 'auto-user',
      teamId,
      balance: 100,
      permissions: ['gateway.chat'],
      currentModelId: bindAuto ? autoRef : 'm1',
      modelQueue: bindAuto ? [autoRef] : ['m1'],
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
  assert.equal(autoProvider.models.length, 1);
  assert.equal(autoProvider.models[0].name, '自动组合');
  assert.equal(autoProvider.models[0].model_id, autoRef);
  assert.deepEqual(autoProvider.auto_system.members.map(m => m.model_id), ['m1', 'm2', 'm3']);
  assert.ok(virtualProvider, '手动虚拟模型分组存在');
  assert.deepEqual(virtualProvider.models.map(m => m.model_id), [manualRef]);
  assert.ok(!virtualProvider.models.some(m => m.model_id === autoRef));

  const autoModels = await req(`/api/user/team/${teamId}/provider/__auto__/models`);
  assert.equal(autoModels.status, 200);
  assert.equal(autoModels.body.provider_name, '自动系统');
  assert.equal(autoModels.body.models.length, 1);
  assert.equal(autoModels.body.models[0].model_id, autoRef);
});

test('API Key 绑定选择器包含自动组合，可绑定到队列/客户端/请求名', async () => {
  const beforeModels = await req(`/api/user/api-keys/${keyId}/models`);
  assert.equal(beforeModels.status, 200);
  const autoOption = beforeModels.body.models.find(m => m.id === autoRef);
  assert.ok(autoOption, '可绑定选项中包含自动组合');
  assert.equal(autoOption.provider_name, '自动系统');
  assert.equal(autoOption.is_auto_system, true);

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

  // 系统托管快捷指令不被普通列表/编辑/删除覆盖
  const list = await req('/api/user/shortcuts');
  assert.equal(list.status, 200);
  assert.ok(!list.body.shortcuts.some(s => s.id === autoShortcutId));
  assert.ok(list.body.shortcuts.some(s => s.id === copied.body.id));
  const edit = await req(`/api/user/shortcuts/${autoShortcutId}`, { method: 'PUT', body: { name: '篡改' } });
  assert.equal(edit.status, 409);
  const del = await req(`/api/user/shortcuts/${autoShortcutId}`, { method: 'DELETE' });
  assert.equal(del.status, 409);

  // 关闭：模型库与绑定选择器隐藏
  const off = await req('/api/user/auto-system', { method: 'PATCH', body: { enabled: false } });
  assert.equal(off.status, 200);
  assert.equal(off.body.auto_system.enabled, false);
  const libOff = await req('/api/user/model-library');
  const teamOff = libOff.body.teams.find(t => t.team_id === teamId);
  assert.ok(!teamOff.providers.some(p => p.provider_id === '__auto__'));
  const keyModelsOff = await req(`/api/user/api-keys/${keyId}/models`);
  assert.ok(!keyModelsOff.body.models.some(m => m.id === autoRef));
  // 已绑定 Key 调用返回明确不可用错误（真实 /v1/chat/completions 在鉴权阶段拦截）
  const chatOff = await req('/v1/chat/completions', {
    method: 'POST',
    headers: { 'x-test-bind-auto': '1' },
    body: { model: autoRef, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(chatOff.status, 403);
  assert.equal(chatOff.body.error.code, 'auto_system_unavailable');

  // 重新开启恢复
  const on = await req('/api/user/auto-system', { method: 'PATCH', body: { enabled: true } });
  assert.equal(on.status, 200);
  assert.equal(on.body.auto_system.status, 'ready');
  const libOn = await req('/api/user/model-library');
  assert.ok(libOn.body.teams.find(t => t.team_id === teamId).providers.some(p => p.provider_id === '__auto__'));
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
});

test('用户没有个人 Team 时，自动系统仍出现在其可用 Team 中', async () => {
  await pool.query('UPDATE teams SET is_personal = FALSE WHERE id = $1', [teamId]);
  try {
    const lib = await req('/api/user/model-library');
    assert.equal(lib.status, 200, JSON.stringify(lib.body));
    const team = lib.body.teams.find(t => t.team_id === teamId);
    const autoProvider = team.providers.find(p => p.provider_id === '__auto__');
    assert.ok(autoProvider, '无个人 Team 时仍注入自动系统');
    assert.equal(autoProvider.models.length, 1);
    const models = await req(`/api/user/team/${teamId}/provider/__auto__/models`);
    assert.equal(models.status, 200);
    assert.equal(models.body.models.length, 1);
  } finally {
    await pool.query('UPDATE teams SET is_personal = TRUE WHERE id = $1', [teamId]);
  }
});
