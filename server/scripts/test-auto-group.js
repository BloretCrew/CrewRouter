'use strict';

// 自动系统选模、持久化、降级/不可用、刷新失败与复制测试。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');
const { ensureShortcutSchema } = require('../utils/shortcut-schema');
const {
  rankUsageCandidates,
  deriveAutoRules,
  buildAutoRouteConfig,
  refreshAutoGroup,
  getAutoGroupState,
  updateAutoPreferences,
  copyAutoGroup,
  autoShortcutId,
} = require('../utils/auto-group');
const { groupFromRow, expandRoute } = require('../utils/shortcut-route-engine');

let cluster;
let pool;

async function setupSchema(db) {
  await db.query(`
    CREATE TABLE users (id serial PRIMARY KEY, username text);
    CREATE TABLE teams (id serial PRIMARY KEY, name text, description text, is_personal boolean DEFAULT TRUE, is_default boolean DEFAULT TRUE);
    CREATE TABLE user_teams (team_id int, user_id int);
    CREATE TABLE providers (
      id varchar(100) PRIMARY KEY, name text, enabled boolean DEFAULT TRUE, created_by int,
      billing_kind varchar(16) DEFAULT '', models_dev_provider_id text,
      quota_enabled boolean DEFAULT FALSE, quota_last_ok boolean, quota_last_result jsonb
    );
    CREATE TABLE models (
      id varchar(100) PRIMARY KEY, name text, provider varchar(100), upstream_model_id varchar(255),
      enabled boolean DEFAULT TRUE, series text, input_price_per_1k_tokens numeric, output_price_per_1k_tokens numeric,
      reference_input_price_per_1k_tokens numeric, reference_output_price_per_1k_tokens numeric,
      release_date date, reasoning boolean, supports_images boolean
    );
    CREATE TABLE team_models (team_id int, model_id varchar(100), enabled boolean DEFAULT TRUE);
    CREATE TABLE user_model_library_hidden_models (user_id int, team_id int, provider_id varchar(100), model_id varchar(100));
    CREATE TABLE usage_records (
      id serial PRIMARY KEY, user_id int, model_id varchar(100), tokens_used bigint DEFAULT 0,
      request_type varchar(50) DEFAULT 'chat', created_at timestamp DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE usage_daily_agg (
      agg_date date, user_id int, model_id varchar(100) DEFAULT '', api_key_id int DEFAULT 0,
      request_source text DEFAULT 'unknown', request_count bigint DEFAULT 0, tokens_used bigint DEFAULT 0
    );
  `);
  await ensureShortcutSchema(db);
}

async function seed(db) {
  await db.query("INSERT INTO users (id, username) VALUES (1, 'u1'), (2, 'u2')");
  await db.query("INSERT INTO teams (id, name) VALUES (1, '个人1'), (2, '个人2')");
  await db.query('INSERT INTO user_teams (team_id, user_id) VALUES (1,1),(2,2)');
  await db.query(`
    INSERT INTO providers (id, name, enabled, billing_kind, models_dev_provider_id) VALUES
    ('p1','Plan Vendor',TRUE,'plan',''), ('p2','Payg Vendor',TRUE,'payg','')
  `);
  await db.query(`
    INSERT INTO models (id, name, provider, upstream_model_id, enabled, output_price_per_1k_tokens, release_date, reasoning, supports_images) VALUES
    ('m1','Alpha Pro','p1','alpha-pro',TRUE, 0.01, '2026-06-01', TRUE, TRUE),
    ('m2','Beta Fast','p2','beta-fast',TRUE, 0.001, '2026-03-01', FALSE, FALSE),
    ('m3','Gamma Hidden','p2','gamma-hidden',TRUE, 0.002, '2026-01-01', FALSE, FALSE),
    ('m4','Delta Off','p2','delta-off',FALSE, 0.002, '2025-01-01', FALSE, FALSE),
    ('m5','Epsilon Plan','p1','epsilon-plan',TRUE, 0.005, '2025-06-01', FALSE, FALSE),
    ('m6','Zeta Judge','p2','zeta-judge',TRUE, 0.0002, '2024-01-01', FALSE, FALSE),
    ('embed-x','text-embedding-3','p2','text-embedding-3',TRUE, 0.0001, '2024-01-01', FALSE, FALSE)
  `);
  await db.query(`
    INSERT INTO team_models (team_id, model_id, enabled)
    SELECT 1, id, TRUE FROM models WHERE id <> 'm4'
  `);
  await db.query(`
    INSERT INTO team_models (team_id, model_id, enabled)
    SELECT 2, id, TRUE FROM models WHERE id IN ('m1','m2')
  `);
  await db.query("INSERT INTO user_model_library_hidden_models (user_id, team_id, provider_id, model_id) VALUES (1,1,'p2','m3')");
  const usage = [
    ['m1', 5, 500], ['m2', 3, 300], ['m3', 2, 200], ['m4', 10, 1000],
    ['m5', 1, 100], ['embed-x', 9, 900],
  ];
  for (const [model, count, tokens] of usage) {
    for (let i = 0; i < count; i += 1) {
      await db.query(
        "INSERT INTO usage_records (user_id, model_id, tokens_used, request_type, created_at) VALUES (1, $1, $2, 'chat', NOW() - INTERVAL '1 hour')",
        [model, Math.ceil(tokens / count)]
      );
    }
  }
  // user2: 只有 1 个模型有用量
  await db.query("INSERT INTO usage_records (user_id, model_id, tokens_used, request_type, created_at) VALUES (2, 'm1', 100, 'chat', NOW() - INTERVAL '2 hour')");
}

before(async () => {
  cluster = createIsolatedPostgres('auto-group');
  pool = new Pool({ ...cluster.connection, max: 3 });
  await cluster.assertIsolation(pool);
  await setupSchema(pool);
  await seed(pool);
});

after(async () => {
  await pool.end();
  cluster.stop();
});

test('纯函数选模：排序、并列规则、过滤隐藏/非聊天', () => {
  const catalog = [
    { id: 'a', model: 'a', name: 'A', out: 10, providerName: 'p', providerId: 'p' },
    { id: 'b', model: 'b', name: 'B', out: 1, providerName: 'p', providerId: 'p' },
    { id: 'c', model: 'c', name: 'C', out: 1, providerName: 'p', providerId: 'p' },
    { id: 'd', model: 'd', name: 'D', out: 1, providerName: 'p', providerId: 'p' },
    { id: 'embed', model: 'embed', name: 'Embed', out: 1, providerName: 'p', providerId: 'p' },
  ];
  const usageRows = [
    { model_id: 'a', requests: 2, tokens: 100, last_used: '2026-12-01T00:00:00Z' },
    { model_id: 'b', requests: 2, tokens: 80, last_used: '2026-12-02T00:00:00Z' },
    { model_id: 'c', requests: 2, tokens: 80, last_used: '2026-12-01T00:00:00Z' },
    { model_id: 'd', requests: 1, tokens: 999, last_used: '2026-12-20T00:00:00Z' },
    { model_id: 'embed', requests: 99, tokens: 1, last_used: '2026-12-20T00:00:00Z' },
  ];
  const out = rankUsageCandidates({ usageRows, catalog, hiddenModelIds: new Set(['d']), topN: 3 });
  // 请求数相同：a 的 tokens 更多排前；b/c tokens 相同再看最近使用时间；embed 因非聊天被过滤
  assert.deepEqual(out.candidates.map(x => x.model_id), ['a', 'b', 'c']);
});

test('纯函数规则推导：图像/高推理/压缩/意图与分类器，跳过缺失能力', () => {
  const catalog = [
    { id: 'm1', model: 'alpha', name: 'Alpha', out: 10, released: 100, reasoning: true, supportsImages: true, tiny: false, maker: false, small: false },
    { id: 'm2', model: 'beta', name: 'Beta', out: 1, released: 50, reasoning: false, supportsImages: false, tiny: false, maker: false, small: false },
    { id: 'm6', model: 'judge', name: 'Judge', out: 0.2, released: 10, reasoning: false, supportsImages: false, tiny: false, maker: false, small: false },
  ];
  const members = [
    { model_id: 'm1', out_price: 10, supports_images: true, reasoning: true },
    { model_id: 'm2', out_price: 1, supports_images: false, reasoning: false },
  ];
  const { rules, classifier } = deriveAutoRules(members, catalog);
  assert.equal(classifier, 'm6');
  assert.ok(rules.some(r => r.images && r.use === 'm1'));
  assert.ok(rules.some(r => r.effort === 'high' && r.use === 'm1'));
  assert.ok(rules.some(r => r.compact && r.use === 'm2'));
  assert.ok(rules.some(r => r.intent && r.use === 'm1'));
  // 无可作分类器的模型（tiny/无价）时意图规则安全跳过
  const noClfCatalog = [{ ...catalog[1], tiny: true, out: 0 }];
  const noClf = deriveAutoRules([{ model_id: 'm2', out_price: 1, supports_images: false, reasoning: false }], noClfCatalog);
  assert.equal(noClf.classifier, '');
  assert.ok(!noClf.rules.some(r => r.images || r.intent));
  // route 动作配置默认 weighted + session
  const route = buildAutoRouteConfig({ members: [{ model_id: 'm1', weight: 1000 }, { model_id: 'm2', weight: 500 }], preferences: { strategy: 'weighted', rules_enabled: true, stays: true }, rules: [], classifier: '' });
  assert.equal(route.config.routing, 'weighted');
  assert.equal(route.config.stays, 'session');
  assert.equal(route.config.members[0].weight, 1000);
});

test('真实刷新：Top3、权重、规则、系统快捷指令与触发器', async () => {
  const state = await refreshAutoGroup(pool, 1, { force: true });
  assert.equal(state.status, 'ready');
  assert.equal(state.callable, true);
  assert.deepEqual(state.members.map(m => m.model_id), ['m1', 'm2', 'm5']);
  assert.deepEqual(state.members.map(m => m.weight), [1000, 600, 200]);
  assert.equal(state.preferences.strategy, 'weighted');
  assert.equal(state.preferences.rules_enabled, true);
  assert.equal(state.preferences.stays, true);
  assert.equal(state.classifier, 'm6');
  assert.ok(state.rules.some(r => r.images && r.use === 'm1'));
  assert.ok(state.rules.some(r => r.compact && r.use === 'm2'));

  const row = (await pool.query('SELECT * FROM shortcuts WHERE id = $1', [autoShortcutId(1)])).rows[0];
  assert.ok(row);
  assert.equal(row.managed_by, 'auto_system');
  assert.equal(row.enabled, true);
  const action = row.config.actions[0];
  assert.equal(action.type, 'route');
  assert.equal(action.config.routing, 'weighted');
  assert.equal(action.config.stays, 'session');
  assert.deepEqual(action.config.members.map(m => m.model_id), ['m1', 'm2', 'm5']);
  const trigger = (await pool.query("SELECT * FROM shortcut_triggers WHERE shortcut_id = $1 AND type = 'virtual_model'", [autoShortcutId(1)])).rows[0];
  assert.ok(trigger);
  assert.equal(trigger.enabled, true);
});

test('用户偏好刷新不覆盖，缺额 1 个成员降级', async () => {
  const updated = await updateAutoPreferences(pool, 1, { strategy: 'order', rules_enabled: false, stays: false });
  assert.equal(updated.preferences.strategy, 'order');
  assert.equal(updated.preferences.rules_enabled, false);
  assert.equal(updated.preferences.stays, false);
  let row = (await pool.query('SELECT * FROM shortcuts WHERE id = $1', [autoShortcutId(1)])).rows[0];
  assert.equal(row.config.actions[0].config.routing, 'order');
  assert.equal(row.config.actions[0].config.stays, 'off');
  assert.deepEqual(row.config.actions[0].config.rules, []);

  // 刷新保留用户偏好
  await refreshAutoGroup(pool, 1, { force: true });
  let state = await getAutoGroupState(pool, 1, { refresh: false });
  assert.equal(state.preferences.strategy, 'order');
  assert.equal(state.preferences.rules_enabled, false);

  // 恢复默认偏好，再禁用 m2/m5 只剩 m1 -> 降级可用
  await updateAutoPreferences(pool, 1, { strategy: 'weighted', rules_enabled: true, stays: true });
  await pool.query("UPDATE team_models SET enabled = FALSE WHERE team_id = 1 AND model_id IN ('m2','m5')");
  state = await refreshAutoGroup(pool, 1, { force: true });
  assert.equal(state.status, 'degraded');
  assert.equal(state.callable, true);
  assert.deepEqual(state.members.map(m => m.model_id), ['m1']);
  assert.equal(state.members.length, 1);
  const trigger = (await pool.query("SELECT * FROM shortcut_triggers WHERE shortcut_id = $1 AND type = 'virtual_model'", [autoShortcutId(1)])).rows[0];
  assert.ok(trigger);
});

test('全部不可用：保留快照、标记不可用且展开不路由到无关模型', async () => {
  await pool.query('UPDATE team_models SET enabled = FALSE WHERE team_id = 1');
  const state = await refreshAutoGroup(pool, 1, { force: true });
  assert.equal(state.status, 'unavailable');
  assert.equal(state.callable, false);
  assert.ok(Array.isArray(state.snapshot_members));
  assert.deepEqual(state.snapshot_members.map(m => m.model_id), ['m1']);
  const row = (await pool.query('SELECT config, auto_meta FROM shortcuts WHERE id = $1', [autoShortcutId(1)])).rows[0];
  assert.ok(Array.isArray(row.config.actions) && row.config.actions[0]);
  const trigger = (await pool.query("SELECT * FROM shortcut_triggers WHERE shortcut_id = $1 AND type = 'virtual_model'", [autoShortcutId(1)])).rows[0];
  assert.ok(trigger);
  const action = row.config.actions[0].config;
  const group = groupFromRow({
    id: autoShortcutId(1), user_id: 1, name: '自动组合', enabled: true,
    routing: action.routing, members: action.members, rules: action.rules,
    classifier: action.classifier, template: action.template, stays: action.stays,
  });
  const expanded = await expandRoute({ db: pool, group, userId: 1, requestBody: { messages: [{ role: 'user', content: 'hi' }] } });
  assert.deepEqual(expanded.members, []);
  assert.equal(expanded.meta.issue, 'no_members');
});

test('达标才生成：1 个模型为空态；日聚合补齐也能达标', async () => {
  const empty = await refreshAutoGroup(pool, 2, { force: true });
  assert.equal(empty.status, 'empty');
  assert.equal(empty.callable, false);
  assert.deepEqual(empty.members, []);
  const emptyTrigger = (await pool.query("SELECT * FROM shortcut_triggers WHERE shortcut_id = $1 AND type = 'virtual_model'", [autoShortcutId(2)])).rows[0];
  assert.equal(emptyTrigger, undefined);

  // 清空明细，改用 usage_daily_agg 两个模型 -> 达标
  await pool.query('DELETE FROM usage_records WHERE user_id = 2');
  await pool.query("INSERT INTO usage_daily_agg (agg_date, user_id, model_id, request_count, tokens_used) VALUES (CURRENT_DATE - 1, 2, 'm1', 4, 400), (CURRENT_DATE - 1, 2, 'm2', 2, 200)");
  const ready = await refreshAutoGroup(pool, 2, { force: true });
  assert.equal(ready.status, 'ready');
  assert.deepEqual(ready.members.map(m => m.model_id), ['m1', 'm2']);
});

test('刷新计算失败保留上一份快照', async () => {
  // 恢复 user1 数据到 ready
  await pool.query("UPDATE team_models SET enabled = TRUE WHERE team_id = 1 AND model_id IN ('m1','m2','m5')");
  const ready = await refreshAutoGroup(pool, 1, { force: true });
  assert.equal(ready.status, 'ready');
  // 让明细和聚合读取都失败
  await pool.query('ALTER TABLE usage_records RENAME TO usage_records_bak');
  await pool.query('ALTER TABLE usage_daily_agg RENAME TO usage_daily_agg_bak');
  const state = await refreshAutoGroup(pool, 1, { force: true });
  assert.equal(state.status, 'ready');
  assert.equal(state.stale, true);
  assert.deepEqual(state.members.map(m => m.model_id), ready.members.map(m => m.model_id));
  assert.equal(state.callable, true);
  await pool.query('ALTER TABLE usage_records_bak RENAME TO usage_records');
  await pool.query('ALTER TABLE usage_daily_agg_bak RENAME TO usage_daily_agg');
});

test('复制为我的路由组：生成普通快捷指令且不影响系统组', async () => {
  const state = await getAutoGroupState(pool, 1, { refresh: false });
  assert.equal(state.callable, true);
  const copied = await copyAutoGroup(pool, 1, { now: new Date('2026-12-29T00:00:00Z') });
  assert.equal(copied.status, 200);
  assert.ok(copied.id);
  assert.ok(copied.ref.startsWith('virtual/'));
  const row = (await pool.query('SELECT * FROM shortcuts WHERE id = $1', [copied.id])).rows[0];
  assert.equal(row.managed_by, 'user');
  assert.equal(row.user_id, 1);
  assert.equal(row.config.actions[0].type, 'route');
  assert.ok(row.config.actions[0].config.members.length >= 2);
  const trigger = (await pool.query("SELECT * FROM shortcut_triggers WHERE shortcut_id = $1 AND type = 'virtual_model'", [copied.id])).rows[0];
  assert.ok(trigger);
  const auto = (await pool.query('SELECT managed_by FROM shortcuts WHERE id = $1', [autoShortcutId(1)])).rows[0];
  assert.equal(auto.managed_by, 'auto_system');
});
