'use strict';

// 自动系统选模、持久化、降级/不可用、刷新失败与复制测试。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');
const { ensureShortcutSchema } = require('../utils/shortcut-schema');
const {
  rankUsageCandidates,
  rankThriftyCandidates,
  comboAttributionRows,
  deriveAutoRules,
  buildAutoRouteConfig,
  refreshAutoGroup,
  getAutoGroupState,
  updateAutoPreferences,
  copyAutoGroup,
  autoShortcutId,
  isAutoShortcutId,
  normalizeVariant,
  sameModelKey,
  computeMergedModelGroups,
  computeTemplateAutoGroups,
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
      request_type varchar(50) DEFAULT 'chat', created_at timestamp DEFAULT CURRENT_TIMESTAMP,
      plugin_meta jsonb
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

  // 极速/省钱变体按最近使用候选池生成；没有最近组合用量时 combo 变体为空态
  const fast = state.variants.fast;
  assert.equal(fast.id, autoShortcutId(1, 'fast'));
  assert.equal(fast.ref, 'virtual/auto-1-fast');
  assert.equal(fast.name, '自动组合·极速');
  assert.equal(fast.status, 'ready');
  assert.equal(fast.preferences.strategy, 'fastest');
  assert.deepEqual(fast.members.map(m => m.model_id), ['m1', 'm2', 'm5']);
  const thrifty = state.variants.thrifty;
  assert.equal(thrifty.id, autoShortcutId(1, 'thrifty'));
  assert.equal(thrifty.name, '自动组合·省钱');
  assert.equal(thrifty.status, 'ready');
  assert.equal(thrifty.preferences.strategy, 'order');
  assert.deepEqual(thrifty.members.map(m => m.model_id), ['m2', 'm5', 'm1']);
  assert.ok(thrifty.rules.some(r => r.effort === 'high' && r.use === 'm1'));
  const combo = state.variants.combo;
  assert.equal(combo.status, 'empty');
  assert.equal(combo.callable, false);
  assert.deepEqual(combo.members, []);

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
  const fastRow = (await pool.query('SELECT * FROM shortcuts WHERE id = $1', [autoShortcutId(1, 'fast')])).rows[0];
  assert.equal(fastRow.config.actions[0].config.routing, 'fastest');
  const thriftyRow = (await pool.query('SELECT * FROM shortcuts WHERE id = $1', [autoShortcutId(1, 'thrifty')])).rows[0];
  assert.equal(thriftyRow.config.actions[0].config.routing, 'order');
  const fastTrigger = (await pool.query("SELECT * FROM shortcut_triggers WHERE shortcut_id = $1 AND type = 'virtual_model'", [autoShortcutId(1, 'fast')])).rows[0];
  assert.ok(fastTrigger);
  assert.equal(fastTrigger.id, 'auto-vm-1-fast');
  const comboTrigger = (await pool.query("SELECT * FROM shortcut_triggers WHERE shortcut_id = $1 AND type = 'virtual_model'", [autoShortcutId(1, 'combo')])).rows[0];
  assert.equal(comboTrigger, undefined);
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
  // 极速/省钱变体同样独立降级为单成员
  assert.equal(state.variants.fast.status, 'degraded');
  assert.deepEqual(state.variants.fast.members.map(m => m.model_id), ['m1']);
  assert.equal(state.variants.thrifty.status, 'degraded');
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
  assert.equal(state.variants.fast.status, 'unavailable');
  assert.equal(state.variants.thrifty.status, 'unavailable');
  assert.equal(state.variants.combo.status, 'empty');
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
  assert.equal(empty.variants.fast.status, 'empty');
  assert.equal(empty.variants.thrifty.status, 'empty');
  assert.equal(empty.variants.combo.status, 'empty');
  assert.equal(empty.variants.combo.callable, false);
  const emptyTrigger = (await pool.query("SELECT * FROM shortcut_triggers WHERE shortcut_id = $1 AND type = 'virtual_model'", [autoShortcutId(2)])).rows[0];
  assert.equal(emptyTrigger, undefined);
  const comboEmptyTrigger = (await pool.query("SELECT * FROM shortcut_triggers WHERE shortcut_id = $1 AND type = 'virtual_model'", [autoShortcutId(2, 'combo')])).rows[0];
  assert.equal(comboEmptyTrigger, undefined);

  // 清空明细，改用 usage_daily_agg 两个模型 -> 达标
  await pool.query('DELETE FROM usage_records WHERE user_id = 2');
  await pool.query("INSERT INTO usage_daily_agg (agg_date, user_id, model_id, request_count, tokens_used) VALUES (CURRENT_DATE - 1, 2, 'm1', 4, 400), (CURRENT_DATE - 1, 2, 'm2', 2, 200)");
  const ready = await refreshAutoGroup(pool, 2, { force: true });
  assert.equal(ready.status, 'ready');
  assert.deepEqual(ready.members.map(m => m.model_id), ['m1', 'm2']);
  assert.equal(ready.variants.fast.status, 'ready');
  assert.deepEqual(ready.variants.fast.members.map(m => m.model_id), ['m1', 'm2']);
  assert.equal(ready.variants.thrifty.status, 'ready');
  assert.deepEqual(ready.variants.thrifty.members.map(m => m.model_id), ['m2', 'm1']);
  assert.equal(ready.variants.combo.status, 'empty');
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

test('纯函数：变体标识、省钱排序与组合归因', () => {
  assert.equal(autoShortcutId(7), 'auto-7');
  assert.equal(autoShortcutId(7, 'main'), 'auto-7');
  assert.equal(autoShortcutId(7, 'fast'), 'auto-7-fast');
  assert.equal(autoShortcutId(7, 'thrifty'), 'auto-7-thrifty');
  assert.equal(autoShortcutId(7, 'combo'), 'auto-7-combo');
  assert.equal(isAutoShortcutId('auto-7'), true);
  assert.equal(isAutoShortcutId('auto-7-combo'), true);
  assert.equal(isAutoShortcutId('auto-copy-7'), false);
  assert.equal(isAutoShortcutId('virtual/auto-7'), false);
  assert.equal(normalizeVariant('merge-glm-4-6'), 'merge-glm-4-6');
  assert.equal(normalizeVariant('tpl-smart'), 'tpl-smart');
  assert.equal(normalizeVariant('../bad'), 'main');
  assert.equal(autoShortcutId(7, 'merge-glm-4-6'), 'auto-7-merge-glm-4-6');
  assert.equal(isAutoShortcutId('auto-7-merge-glm-4-6'), true);

  // magpie SameModel 归一化规则
  assert.equal(sameModelKey('anthropic/claude-opus-5.5'), 'claude-opus-5-5');
  assert.equal(sameModelKey('claude-opus-5-5-20260801'), 'claude-opus-5-5');
  assert.equal(sameModelKey('deepseek-v4p1'), 'deepseek-v4-1');
  assert.equal(sameModelKey('GPT-6 Sol'), 'gpt-6-sol');
  assert.equal(sameModelKey('glm-4.6@1m'), 'glm-4-6');
  assert.equal(sameModelKey('claude-opus-4-6:batch'), 'claude-opus-4-6:batch');
  assert.equal(sameModelKey('qwen-2507'), 'qwen-2507');

  // 合并组：同一供应商只取 1 个成员，至少 2 个不同供应商才成组；隐藏模型不计入
  const merged = computeMergedModelGroups({
    catalog: [
      { id: 'a1', model: 'glm-4.6', name: 'GLM-4.6', providerId: 'p1', providerName: 'P1', out: 2, billingKind: 'plan' },
      { id: 'b1', model: 'glm-4-6-20260910', name: 'GLM-4.6', providerId: 'p2', providerName: 'P2', out: 3 },
      { id: 'b2', model: 'glm-4.6@1m', name: 'GLM-4.6 1M', providerId: 'p2', providerName: 'P2', out: 3 },
      { id: 'h1', model: 'solo-x', name: 'SoloX', providerId: 'p1', providerName: 'P1', out: 1 },
      { id: 'h2', model: 'solo-x', name: 'SoloX', providerId: 'p2', providerName: 'P2', out: 1 },
      { id: 'e1', model: 'text-embedding-3', name: 'Embed', providerId: 'p1', providerName: 'P1' },
      { id: 'e2', model: 'text-embedding-3', name: 'Embed', providerId: 'p2', providerName: 'P2' },
    ],
    hiddenModelIds: new Set(['h1']),
  });
  assert.equal(merged.length, 1);
  assert.equal(merged[0].variant, 'merge-glm-4-6');
  assert.deepEqual(merged[0].candidates.map(m => m.model_id).sort(), ['a1', 'b1']);

  // 常用组合模板：只有满足条件的模板产出
  const tpls = computeTemplateAutoGroups([
    { id: 's1', model: 'strong-x', name: 'Strong', providerId: 'p1', providerName: 'P1', out: 20, billingKind: 'plan', released: 100 },
    { id: 'c1', model: 'cheap-x', name: 'Cheap', providerId: 'p2', providerName: 'P2', out: 1, small: true, billingKind: 'payg', released: 90 },
  ]);
  assert.ok(tpls.some(t => t.variant === 'tpl-smart' && t.useTemplateRules && t.rules.some(r => r.intent)));
  assert.ok(tpls.some(t => t.variant === 'tpl-plan'));
  assert.ok(!tpls.some(t => t.variant === 'tpl-even'));

  // 全为占位默认价（out=1000）时模板仍能按 small 型号与厂商推导；通用 auto 别名不合并
  const pricedPlaceholder = computeTemplateAutoGroups([
    { id: 'a1', model: 'vendor-alpha-pro', name: 'vendor-alpha-pro', providerId: 'p1', out: 1000, released: 100 },
    { id: 'a2', model: 'vendor-beta-flash', name: 'vendor-beta-flash', providerId: 'p2', out: 1000, small: true, released: 90 },
    { id: 'b2', model: 'other-gamma-flash', name: 'other-gamma-flash', providerId: 'p2', out: 1000, small: true, released: 80 },
  ]);
  assert.ok(pricedPlaceholder.some(t => t.variant === 'tpl-smart'));
  assert.ok(pricedPlaceholder.some(t => t.variant === 'tpl-steady'));
  const aliasMerged = computeMergedModelGroups({
    catalog: [
      { id: 'al1', model: 'copilot/auto', name: 'auto', providerId: 'p1', providerName: 'P1' },
      { id: 'al2', model: 'workbuddy/auto', name: 'Fast', providerId: 'p2', providerName: 'P2' },
      { id: 'ds1', model: 'deepseek-v3.2', name: 'deepseek-v3.2', providerId: 'p1', providerName: 'P1' },
      { id: 'ds2', model: 'deepseek/deepseek-v3-2-20260901', name: 'deepseek-v3-2', providerId: 'p2', providerName: 'P2' },
    ],
  });
  assert.deepEqual(aliasMerged.map(g => [g.variant, g.name]), [['merge-deepseek-v3-2', '合并·DeepSeek-v3.2']]);

  const ordered = rankThriftyCandidates([
    { model_id: 'a', out_price: 0.01 },
    { model_id: 'b', out_price: 0 },
    { model_id: 'c', out_price: 0.002 },
  ]);
  assert.deepEqual(ordered.map(x => x.model_id), ['c', 'a', 'b']);

  const rows = comboAttributionRows([
    { requests: 4, tokens: 400, last_used: '2026-12-01T00:00:00Z', members: ['a', 'b'] },
    { requests: 2, tokens: 200, last_used: '2026-12-02T00:00:00Z', members: ['b', 'c'] },
  ]);
  const byId = Object.fromEntries(rows.map(row => [row.model_id, row]));
  assert.equal(byId.a.requests, 2);
  assert.equal(byId.b.requests, 3);
  assert.equal(byId.c.requests, 1);
  assert.equal(byId.b.tokens, 300);
});

test('多组合：最近组合识别、成员归因、独立偏好/复制、关闭重开与用量消失', async () => {
  await pool.query("INSERT INTO users (id, username) VALUES (3, 'u3') ON CONFLICT (id) DO NOTHING");
  await pool.query("INSERT INTO teams (id, name) VALUES (3, '个人3') ON CONFLICT (id) DO NOTHING");
  await pool.query('INSERT INTO user_teams (team_id, user_id) VALUES (3, 3) ON CONFLICT DO NOTHING');
  await pool.query("INSERT INTO team_models (team_id, model_id, enabled) SELECT 3, id, TRUE FROM models WHERE id IN ('m1','m2','m5') ON CONFLICT DO NOTHING");

  const routeConfig = (members) => JSON.stringify({
    version: 1,
    variables: {},
    actions: [{
      id: 'route', type: 'route',
      config: {
        routing: 'order',
        members: members.map(id => ({ model_id: id, enabled: true, weight: 1 })),
        rules: [], classifier: '', template: '', stays: 'off',
      },
    }],
    output: {},
  });
  await pool.query(
    `INSERT INTO shortcuts (id, user_id, name, description, enabled, config, draft, managed_by)
     VALUES ('combo-a', 3, '手工组合A', 'manual', TRUE, $1::jsonb, FALSE, 'user'),
            ('combo-b', 3, '手工组合B', 'manual', TRUE, $2::jsonb, FALSE, 'user'),
            ($3, 3, '自动组合', 'auto', TRUE, $4::jsonb, FALSE, 'auto_system')
     ON CONFLICT (id) DO NOTHING`,
    [routeConfig(['m1', 'm2']), routeConfig(['m2', 'm5']), autoShortcutId(3), routeConfig(['m5'])]
  );

  // 直接模型用量（保持主/极速/省钱组合可用）
  for (let i = 0; i < 3; i += 1) {
    await pool.query("INSERT INTO usage_records (user_id, model_id, tokens_used, request_type, created_at) VALUES (3, $1, 100, 'chat', NOW() - INTERVAL '1 hour')", [i % 2 === 0 ? 'm1' : 'm2']);
  }
  // 最近使用的自建组合：combo-a 4 次（m1/m2），combo-b 2 次（m2/m5）
  for (let i = 0; i < 4; i += 1) {
    await pool.query(
      "INSERT INTO usage_records (user_id, model_id, tokens_used, request_type, created_at, plugin_meta) VALUES (3, $1, 100, 'chat', NOW() - INTERVAL '1 hour', $2::jsonb)",
      [i % 2 === 0 ? 'm1' : 'm2', JSON.stringify({ shortcut: { shortcut_id: 'combo-a' } })]
    );
  }
  for (let i = 0; i < 2; i += 1) {
    await pool.query(
      "INSERT INTO usage_records (user_id, model_id, tokens_used, request_type, created_at, plugin_meta) VALUES (3, $1, 100, 'chat', NOW() - INTERVAL '1 hour', $2::jsonb)",
      [i % 2 === 0 ? 'm2' : 'm5', JSON.stringify({ shortcut: { shortcut_id: 'combo-b' } })]
    );
  }
  // 自动系统自身的用量不计入最近组合（否则 m5 会被 100 次调用推到第一）
  for (let i = 0; i < 100; i += 1) {
    await pool.query(
      "INSERT INTO usage_records (user_id, model_id, tokens_used, request_type, created_at, plugin_meta) VALUES (3, 'm5', 10, 'chat', NOW() - INTERVAL '1 hour', $1::jsonb)",
      [JSON.stringify({ shortcut: { shortcut_id: autoShortcutId(3) } })]
    );
  }

  const state = await refreshAutoGroup(pool, 3, { force: true });
  assert.equal(state.enabled, true);
  assert.equal(state.status, 'ready');
  assert.ok(state.groups.length >= 4);
  for (const kind of ['main', 'fast', 'thrifty', 'combo']) assert.ok(state.variants[kind], `包含 ${kind} 变体`);
  assert.equal(state.variants.fast.status, 'ready');
  assert.equal(state.variants.thrifty.status, 'ready');
  const combo = state.variants.combo;
  assert.equal(combo.status, 'ready');
  assert.equal(combo.callable, true);
  assert.equal(combo.name, '自动组合·最近组合');
  assert.equal(combo.preferences.strategy, 'weighted');
  assert.deepEqual(combo.members.map(m => m.model_id), ['m2', 'm1', 'm5']);
  assert.equal(combo.members[0].share, 50);
  assert.ok(combo.members[0].requests === 3);
  const comboRow = (await pool.query('SELECT config, auto_meta FROM shortcuts WHERE id = $1', [autoShortcutId(3, 'combo')])).rows[0];
  assert.equal(comboRow.config.actions[0].config.routing, 'weighted');
  assert.deepEqual(comboRow.config.actions[0].config.members.map(m => m.model_id), ['m2', 'm1', 'm5']);

  // 按变体更新偏好，不影响主组合
  const patched = await updateAutoPreferences(pool, 3, { strategy: 'order', rules_enabled: false, stays: false }, { variant: 'fast' });
  assert.equal(patched.variants.fast.preferences.strategy, 'order');
  assert.equal(patched.variants.fast.preferences.rules_enabled, false);
  assert.equal(patched.variants.fast.preferences.stays, false);
  assert.equal(patched.preferences.strategy, 'weighted');
  assert.equal(patched.preferences.rules_enabled, true);
  const fastRow = (await pool.query('SELECT config FROM shortcuts WHERE id = $1', [autoShortcutId(3, 'fast')])).rows[0];
  assert.equal(fastRow.config.actions[0].config.routing, 'order');
  assert.equal(fastRow.config.actions[0].config.stays, 'off');
  assert.deepEqual(fastRow.config.actions[0].config.rules, []);

  // 按变体复制
  const copied = await copyAutoGroup(pool, 3, { variant: 'fast', now: new Date('2026-12-30T00:00:00Z') });
  assert.equal(copied.status, 200);
  assert.equal(copied.variant, 'fast');
  assert.equal(copied.name, '自动组合·极速（副本）');
  assert.deepEqual(copied.members.map(m => m.model_id), patched.variants.fast.members.map(m => m.model_id));
  const copiedRow = (await pool.query('SELECT managed_by, config FROM shortcuts WHERE id = $1', [copied.id])).rows[0];
  assert.equal(copiedRow.managed_by, 'user');
  assert.equal(copiedRow.config.actions[0].config.routing, 'order');

  // 关闭：所有变体一起禁用，触发器移除
  const off = await updateAutoPreferences(pool, 3, { enabled: false });
  assert.equal(off.enabled, false);
  for (const def of ['main', 'fast', 'thrifty', 'combo']) {
    assert.equal(off.variants[def].status, 'disabled');
    assert.equal(off.variants[def].callable, false);
    const trigger = (await pool.query("SELECT * FROM shortcut_triggers WHERE shortcut_id = $1 AND type = 'virtual_model'", [autoShortcutId(3, def)])).rows[0];
    assert.equal(trigger, undefined);
  }

  // 重新开启：立即重算，保留各变体偏好
  const on = await updateAutoPreferences(pool, 3, { enabled: true });
  assert.equal(on.enabled, true);
  assert.equal(on.status, 'ready');
  assert.equal(on.variants.fast.preferences.strategy, 'order');
  assert.equal(on.variants.combo.status, 'ready');

  // 组合用量消失：combo 变体保留快照并标记不可用，其他组合不受影响
  await pool.query("DELETE FROM usage_records WHERE user_id = 3 AND plugin_meta ? 'shortcut'");
  const after = await refreshAutoGroup(pool, 3, { force: true });
  assert.equal(after.status, 'ready');
  assert.equal(after.variants.fast.status, 'ready');
  assert.equal(after.variants.thrifty.status, 'ready');
  assert.equal(after.variants.combo.status, 'unavailable');
  assert.equal(after.variants.combo.callable, false);
  assert.deepEqual(after.variants.combo.snapshot_members.map(m => m.model_id), ['m2', 'm1', 'm5']);
  const comboTrigger = (await pool.query("SELECT * FROM shortcut_triggers WHERE shortcut_id = $1 AND type = 'virtual_model'", [autoShortcutId(3, 'combo')])).rows[0];
  assert.ok(comboTrigger);
});

test('动态自动组：跨供应商合并组与常用组合落库、偏好、复制与失效下架', async () => {
  await pool.query(`
    INSERT INTO models (id, name, provider, upstream_model_id, enabled, output_price_per_1k_tokens, release_date, reasoning, supports_images) VALUES
    ('mg1','GLM-4.6','p1','glm-4.6',TRUE,0.002,'2026-08-01',TRUE,TRUE),
    ('mg2','GLM-4.6','p2','glm-4-6-20260910',TRUE,0.003,'2026-08-01',TRUE,TRUE),
    ('mg3','GLM-4.6 Extra','p2','glm-4.6@1m',TRUE,0.003,'2026-08-01',TRUE,TRUE)
    ON CONFLICT (id) DO NOTHING
  `);
  await pool.query("INSERT INTO team_models (team_id, model_id, enabled) VALUES (1,'mg1',TRUE),(1,'mg2',TRUE),(1,'mg3',TRUE) ON CONFLICT DO NOTHING");

  const state = await refreshAutoGroup(pool, 1, { force: true });
  const mergeEntry = Object.values(state.variants).find(g => g.variant.startsWith('merge-') && g.members.some(m => m.model_id === 'mg1'));
  assert.ok(mergeEntry, '跨供应商同款模型生成合并组');
  assert.equal(mergeEntry.status, 'ready');
  assert.ok(mergeEntry.name.startsWith('合并·'));
  assert.ok(mergeEntry.members.some(m => m.model_id === 'mg2'), '另一供应商同款模型也在合并组中');
  const providerIds = mergeEntry.members.map(m => m.provider_id);
  assert.equal(new Set(providerIds).size, providerIds.length, '每个供应商只占一个成员名额');
  assert.equal(mergeEntry.preferences.strategy, 'smart');
  assert.equal(mergeEntry.callable, true);

  const tplSmart = state.variants['tpl-smart'];
  assert.ok(tplSmart, '常用组合模板生成难易分流组');
  assert.equal(tplSmart.name, '常用组合·难易分流');
  assert.equal(tplSmart.status, 'ready');
  assert.equal(tplSmart.preferences.rules_enabled, true);
  assert.ok(tplSmart.rules.some(r => r.intent), '模板意图规则已写入');

  const mergeRow = (await pool.query('SELECT name, enabled FROM shortcuts WHERE id = $1', [mergeEntry.id])).rows[0];
  assert.equal(mergeRow.name, mergeEntry.name);
  assert.equal(mergeRow.enabled, true);
  const mergeTrigger = (await pool.query("SELECT * FROM shortcut_triggers WHERE shortcut_id = $1 AND type = 'virtual_model'", [mergeEntry.id])).rows[0];
  assert.ok(mergeTrigger);
  assert.equal(mergeTrigger.config.name, mergeEntry.name);

  // 动态组独立偏好持久化，不影响主组合
  const prevMainStrategy = (await getAutoGroupState(pool, 1, { refresh: false })).variants.main.preferences.strategy;
  const patched = await updateAutoPreferences(pool, 1, { strategy: 'rotate', rules_enabled: true, stays: false }, { variant: mergeEntry.variant });
  assert.equal(patched.variants[mergeEntry.variant].preferences.strategy, 'rotate');
  assert.equal(patched.variants[mergeEntry.variant].preferences.stays, false);
  assert.equal(patched.variants.main.preferences.strategy, prevMainStrategy);
  const patchedRow = (await pool.query('SELECT config FROM shortcuts WHERE id = $1', [mergeEntry.id])).rows[0];
  assert.equal(patchedRow.config.actions[0].config.routing, 'rotate');
  assert.equal(patchedRow.config.actions[0].config.stays, 'off');

  const nonRefresh = await getAutoGroupState(pool, 1, { refresh: false });
  assert.ok(nonRefresh.variants[mergeEntry.variant]);
  assert.ok(nonRefresh.groups.some(g => g.variant === mergeEntry.variant));

  const copied = await copyAutoGroup(pool, 1, { variant: mergeEntry.variant, now: new Date('2026-12-31T00:00:00Z') });
  assert.equal(copied.status, 200);
  assert.equal(copied.name, `${mergeEntry.name}（副本）`);

  // 另一供应商下架同款模型后：合并组不再生成，旧快捷指令停用且虚拟触发器移除
  await pool.query("DELETE FROM team_models WHERE team_id = 1 AND model_id IN ('mg2','mg3')");
  const after = await refreshAutoGroup(pool, 1, { force: true });
  assert.equal(after.variants[mergeEntry.variant], undefined);
  const staleRow = (await pool.query('SELECT enabled FROM shortcuts WHERE id = $1', [mergeEntry.id])).rows[0];
  assert.equal(staleRow.enabled, false);
  const staleTrigger = (await pool.query("SELECT * FROM shortcut_triggers WHERE shortcut_id = $1 AND type = 'virtual_model'", [mergeEntry.id])).rows[0];
  assert.equal(staleTrigger, undefined);

  await pool.query("DELETE FROM team_models WHERE team_id = 1 AND model_id = 'mg1'");
  await refreshAutoGroup(pool, 1, { force: true });
});
