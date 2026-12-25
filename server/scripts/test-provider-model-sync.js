'use strict';
// Drives the shipped auto-sync worker, scheduler and models.dev price helpers
// against an isolated PostgreSQL cluster. Network fetch and models.dev index are
// injected fixtures; database writes, matching and price merging are the real code.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');

const ROOT = path.join(__dirname, '..');
const WORKER_PATH = path.join(ROOT, 'utils/provider-model-sync.js');
const MIGRATION_PATH = path.join(ROOT, 'db/migrations/providers.js');
const realLookup = require('../provider-lookup');
const realCleanup = require('../utils/model-access-cleanup');

function loadSyncModule(pool, { fetch, index = {} }) {
  const source = fs.readFileSync(WORKER_PATH, 'utf8');
  const module = { exports: {} };
  const scheduledIds = [];
  module.scheduledNewModelIds = scheduledIds;
  vm.runInNewContext(source, {
    module,
    exports: module.exports,
    require(id) {
      switch (id) {
        case './automatic-billing-rates': return { scheduleNewModelsAutomaticBillingRates(ids) { scheduledIds.push(...ids); } };
        case 'crypto': return require('node:crypto');
        case '../logger': return { info() {}, warn() {}, error() {} };
        case '../models/database': return { pool };
        case './provider-model-fetch': return { fetchUpstreamModelsForProvider: fetch };
        case './model-access-cleanup': return realCleanup;
        case './frontier-auto-add': return require('../utils/frontier-auto-add');
        case './model-series': return require('../utils/model-series');
        case '../provider-lookup': return { ...realLookup, fetchProvidersIndex: async () => index };
        default: return require(id);
      }
    },
    Object, JSON, Map, Set, Date, Math, Error, Number, String, Array, parseInt, AbortSignal,
    setInterval, clearInterval, setTimeout, clearTimeout,
  }, { filename: WORKER_PATH });
  return { ...module.exports, scheduledNewModelIds: module.scheduledNewModelIds };
}

function loadMigration(pool) {
  const source = fs.readFileSync(MIGRATION_PATH, 'utf8');
  const start = source.indexOf('async function ensureProviderModelSyncColumns');
  const end = source.indexOf('\n}\n', start) + 3;
  const fn = new Function('pool', 'Logger', 'encryptSecret', `${source.slice(start, end)}; return ensureProviderModelSyncColumns;`);
  return fn(pool, { info() {}, error() { throw new Error([...arguments].join(' ')); } }, v => v);
}

async function setupSchema(pool) {
  await pool.query(`
    CREATE TABLE providers (
      id text PRIMARY KEY, name text, base_url text, models_url text, api_key text, api_keys jsonb,
      format text, enabled boolean, created_by int, endpoints jsonb DEFAULT '[]'::jsonb,
      gateway_id text,
      model_sync_enabled boolean DEFAULT FALSE, models_dev_provider_id varchar(200) DEFAULT '',
      model_sync_last_checked_at timestamptz, model_sync_last_ok boolean,
      model_sync_last_result jsonb, model_sync_last_error text
    );
    CREATE TABLE models (
      id text PRIMARY KEY, name text, provider text REFERENCES providers(id), upstream_model_id text,
      enabled boolean DEFAULT TRUE, series text DEFAULT '',
      input_price_per_1k_tokens numeric(12,6) DEFAULT 0, output_price_per_1k_tokens numeric(12,6) DEFAULT 0,
      cached_output_price_per_1k_tokens numeric(12,6) DEFAULT 0,
      reference_input_price_per_1k_tokens numeric(12,6) DEFAULT 0,
      reference_output_price_per_1k_tokens numeric(12,6) DEFAULT 0,
      reference_cached_output_price_per_1k_tokens numeric(12,6) DEFAULT 0
    );
    CREATE TABLE teams (id int PRIMARY KEY, is_frontier boolean DEFAULT FALSE, is_personal boolean DEFAULT FALSE);
    CREATE TABLE team_models (team_id int, model_id text, enabled boolean, UNIQUE(team_id, model_id));
    CREATE TABLE api_keys (id int PRIMARY KEY, current_model_id text, fusion_judge_model_id text,
      fusion_outer_model_id text, fusion_panel_models jsonb);
    CREATE TABLE api_key_models (id int, api_key_id int, model_id text, sort_order int);
    CREATE TABLE api_key_harness_models (api_key_id int, model_id text);
    CREATE TABLE settings (key text PRIMARY KEY, value jsonb);
    CREATE TABLE instance_settings (singleton_key text PRIMARY KEY, edition text);
    CREATE TABLE series (name text PRIMARY KEY, icon_url text DEFAULT '');
    INSERT INTO series VALUES ('Claude', '/icons/series/claude.svg'), ('GPT', '/icons/series/gpt.svg');
    INSERT INTO teams VALUES (1, TRUE, FALSE);
  `);
}

test('models.dev 价格换算与合并规则', () => {
  const prices = realLookup.pricesFromModelsDevCost({ input: 3, output: 15, cache_read: 0.3, cache_write: 9 });
  assert.deepEqual(prices, { input: 0.003, output: 0.015, cached_output: 0.0003 });

  const merged = realLookup.buildModelPriceUpdate(
    { input_price_per_1k_tokens: '0.5', output_price_per_1k_tokens: '0', cached_output_price_per_1k_tokens: null },
    { cost: { input: 3, output: 15, cache_read: 0.3 } }
  );
  assert.equal(merged.reference_input_price_per_1k_tokens, 0.003);
  assert.equal(merged.reference_output_price_per_1k_tokens, 0.015);
  assert.equal(merged.reference_cached_output_price_per_1k_tokens, 0.0003);
  assert.equal(merged.input_price_per_1k_tokens, undefined, '管理员已设实际价不覆盖');
  assert.equal(merged.output_price_per_1k_tokens, 0.015, '实际价为 0 时回填');
  assert.equal(merged.cached_output_price_per_1k_tokens, 0.0003, '实际价为空时回填');
  assert.equal(realLookup.buildModelPriceUpdate({}, { cost: {} }), null);
});

test('models.dev 匹配：登记 id 优先、全局唯一兜底、歧义跳过', () => {
  const index = {
    acme: { models: {
      'claude-x': { id: 'claude-x', canonical_model_id: 'anthropic/claude-x', cost: { input: 1, output: 2 } },
    } },
    other: { models: {
      'claude-x': { id: 'claude-x', canonical_model_id: 'anthropic/claude-x', cost: { input: 9, output: 9 } },
    } },
    third: { models: {
      'shared-lone': { id: 'shared-lone', cost: { input: 5, output: 6 } },
    } },
    fourth: { models: {
      'amb-a': { id: 'amb-a', canonical_model_id: 'vendor/shared-dup', cost: { input: 1, output: 1 } },
    } },
    fifth: { models: {
      'amb-b': { id: 'amb-b', canonical_model_id: 'vendor/shared-dup', cost: { input: 2, output: 2 } },
    } },
  };
  const registered = realLookup.resolveModelMetadata(index, { models_dev_provider_id: 'acme' }, 'claude-x');
  assert.equal(registered.provider_id, 'acme');
  assert.equal(registered.confidence, 'registered');
  assert.equal(registered.model.cost.input, 1);

  const global = realLookup.resolveModelMetadata(index, { models_dev_provider_id: '' }, 'shared-lone');
  assert.equal(global.confidence, 'global');
  assert.equal(global.provider_id, 'third');

  const canonical = realLookup.resolveModelMetadata(index, { models_dev_provider_id: '' }, 'shared-dup');
  assert.equal(canonical, null, '多个供应商命中视为置信度不足');

  assert.equal(realLookup.resolveModelMetadata(index, { models_dev_provider_id: 'acme' }, 'missing-model'), null);

  // 大小写不一致时按唯一匹配兜底，多个大小写变体时仍跳过
  const caseIndex = {
    hf: { models: {
      'mistralai/Mistral-Large-4-1T-A52B': { id: 'mistralai/Mistral-Large-4-1T-A52B', cost: { input: 0.7, output: 2.1 } },
      'Dup-A': { id: 'Dup-A', cost: { input: 1, output: 1 } },
      'dup-a': { id: 'dup-a', cost: { input: 2, output: 2 } },
    } },
  };
  const caseMatch = realLookup.resolveModelMetadata(caseIndex, { models_dev_provider_id: 'hf' }, 'mistralai/mistral-large-4-1t-a52b');
  assert.equal(caseMatch.confidence, 'registered');
  assert.equal(caseMatch.model.cost.input, 0.7);
  assert.equal(realLookup.resolveModelMetadata(caseIndex, { models_dev_provider_id: 'hf' }, 'DUP-A'), null, '多个大小写变体视为歧义');

  // 基名共识：仅当所有同名候选价格完全一致时兜底（如箭头模型 / grok-build-0.1）
  const basenameIndex = {
    first: { models: { 'vendor/arrow-2.5': { id: 'vendor/arrow-2.5', cost: { input: 4, output: 20, cache_read: 0.4 } } } },
    second: { models: { 'arrow-2.5': { id: 'arrow-2.5', cost: { input: 4, output: 20, cache_read: 0.4 } } } },
    third: { models: { 'vendor/conflict-x': { id: 'vendor/conflict-x', cost: { input: 1, output: 2 } } } },
    fourth: { models: { 'conflict-x': { id: 'conflict-x', cost: { input: 2, output: 4 } } } },
  };
  const consensus = realLookup.resolveModelMetadata(basenameIndex, { models_dev_provider_id: '' }, 'local/arrow-2.5');
  assert.equal(consensus.confidence, 'global_basename');
  assert.equal(consensus.model.cost.input, 4);
  assert.equal(realLookup.resolveModelMetadata(basenameIndex, { models_dev_provider_id: '' }, 'local/conflict-x'), null, '同名价格不一致跳过');
});

test('自动同步：新增启用挂前沿、下架禁用清绑定、价格回填不覆盖、失败零改动、调度到期筛选', async () => {
  const cluster = createIsolatedPostgres('provider-model-sync');
  const pool = new Pool({ ...cluster.connection, max: 6 });
  try {
    await cluster.assertIsolation(pool);
    await setupSchema(pool);

    // 迁移幂等（真实迁移源码连跑两次）
    const migrate = loadMigration(pool);
    await migrate();
    await migrate();
    const cols = (await pool.query("SELECT column_name FROM information_schema.columns WHERE table_name='providers'")).rows.map(r => r.column_name);
    for (const expected of ['model_sync_enabled', 'models_dev_provider_id', 'model_sync_last_checked_at', 'model_sync_last_ok', 'model_sync_last_result', 'model_sync_last_error']) {
      assert.equal(cols.filter(c => c === expected).length, 1, `${expected} 只应存在一次`);
    }
    console.log('MIGRATION_IDEMPOTENT_OK');

    const index = {
      acme: { models: {
        other: { id: 'other', cost: { input: 4, output: 10, cache_read: null } },
        'claude-new': { id: 'claude-new', cost: { input: 2, output: 8, cache_read: 0.2 } },
      } },
    };
    const fetchCalls = [];
    let upstream = { ok: true, models: [{ id: 'other', name: 'Other' }, { id: 'claude-new', name: 'Claude New' }] };
    const fetchStub = async provider => {
      fetchCalls.push(provider.id);
      return upstream;
    };
    const sync = loadSyncModule(pool, { fetch: fetchStub, index });

    await pool.query(`INSERT INTO providers
      (id, name, base_url, api_key, format, enabled, created_by, model_sync_enabled, models_dev_provider_id)
      VALUES ('p1','Acme','https://acme.test/v1','secret','openai',TRUE,NULL,TRUE,'acme')`);
    await pool.query(`INSERT INTO models
      (id, name, provider, upstream_model_id, enabled, input_price_per_1k_tokens, output_price_per_1k_tokens)
      VALUES ('m-old','old','p1','old',TRUE,0.7,0.7),
             ('m-other','other','p1','other',TRUE,0,9.9),
             ('m-off','keepoff','p1','keepoff',FALSE,0,0)`);
    await pool.query(`INSERT INTO team_models VALUES (1,'m-old',TRUE),(1,'m-off',TRUE),(1,'m-other',TRUE)`);
    await pool.query(`INSERT INTO api_keys VALUES (1,'m-old','m-old',NULL,'["m-old"]')`);
    await pool.query(`INSERT INTO api_key_models VALUES (1,1,'m-old',0)`);
    await pool.query(`INSERT INTO api_key_harness_models VALUES (1,'m-old')`);

    const result = await sync.syncProviderModels('p1');
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.added, 1);
    assert.equal(result.disabled, 1);

    const rows = (await pool.query('SELECT * FROM models WHERE provider=$1 ORDER BY id', ['p1'])).rows;
    const byUpstream = Object.fromEntries(rows.map(r => [r.upstream_model_id, r]));
    const newModel = byUpstream['claude-new'];
    assert.deepEqual(sync.scheduledNewModelIds, [newModel.id], '供应商自动同步只对新增模型触发自动倍率，不含下架或存量模型');
    assert.equal(rows.length, 4, '下架模型保留记录');
    assert.equal(byUpstream.old.enabled, false, '下架模型被禁用');
    assert.equal(byUpstream.keepoff.enabled, false, '本地已禁用保持');
    assert.equal(byUpstream['claude-new'].enabled, true, '新增模型启用');
    assert.equal(newModel.series, 'Claude', '新增模型回填系列');
    assert.equal(Number(newModel.input_price_per_1k_tokens), 0.002);
    assert.equal(Number(newModel.output_price_per_1k_tokens), 0.008);
    assert.equal(Number(newModel.reference_cached_output_price_per_1k_tokens), 0.0002);
    assert.equal(Number(byUpstream.other.input_price_per_1k_tokens), 0.004, '0 实际价被回填');
    assert.equal(Number(byUpstream.other.output_price_per_1k_tokens), 9.9, '管理员实际价不覆盖');
    assert.equal(Number(byUpstream.other.reference_output_price_per_1k_tokens), 0.01, '参考价始终刷新');
    assert.equal(Number(byUpstream.old.input_price_per_1k_tokens), 0.7, '下架模型实际价保留');

    const frontier = (await pool.query("SELECT count(*)::int AS n FROM team_models WHERE model_id=$1 AND team_id=1", [newModel.id])).rows[0].n;
    assert.equal(frontier, 1, '新增模型挂前沿 Team');
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM team_models WHERE model_id='m-old'")).rows[0].n, 0);
    const key = (await pool.query('SELECT * FROM api_keys WHERE id=1')).rows[0];
    assert.equal(key.current_model_id, null);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM api_key_harness_models WHERE model_id='m-old'")).rows[0].n, 0);

    const provider = (await pool.query('SELECT * FROM providers WHERE id=$1', ['p1'])).rows[0];
    assert.equal(provider.model_sync_last_ok, true);
    assert.ok(provider.model_sync_last_checked_at);
    assert.equal(provider.model_sync_last_result.added, 1);
    assert.equal(provider.model_sync_last_result.disabled, 1);

    // 上游失败：本地零改动
    const before = JSON.stringify((await pool.query('SELECT * FROM models ORDER BY id')).rows);
    upstream = { ok: false, error: 'synthetic upstream down' };
    const failure = await sync.syncProviderModels('p1');
    assert.equal(failure.ok, false);
    assert.equal(JSON.stringify((await pool.query('SELECT * FROM models ORDER BY id')).rows), before);
    const failedProvider = (await pool.query('SELECT * FROM providers WHERE id=$1', ['p1'])).rows[0];
    assert.equal(failedProvider.model_sync_last_ok, false);
    assert.match(failedProvider.model_sync_last_error, /synthetic upstream down/);

    // 上游空列表：同样不改动本地
    upstream = { ok: true, models: [] };
    assert.equal((await sync.syncProviderModels('p1')).ok, false);
    assert.equal(JSON.stringify((await pool.query('SELECT * FROM models ORDER BY id')).rows), before);

    // 调度到期筛选：全局开关、供应商开关、到期、个人供应商排除
    upstream = { ok: true, models: [{ id: 'other', name: 'Other' }, { id: 'claude-new', name: 'Claude New' }] };
    await pool.query(`INSERT INTO providers
      (id, name, base_url, api_key, format, enabled, created_by, model_sync_enabled, model_sync_last_checked_at, gateway_id)
      VALUES ('p-due','Due','https://due.test/v1','k','openai',TRUE,NULL,TRUE,NULL,NULL),
             ('p-fresh','Fresh','https://fresh.test/v1','k','openai',TRUE,NULL,TRUE,NOW(),NULL),
             ('p-off','Off','https://off.test/v1','k','openai',TRUE,NULL,FALSE,NULL,NULL),
             ('p-user','User','https://user.test/v1','k','openai',TRUE,5,TRUE,NULL,NULL),
             ('p-gateway','Gateway child','https://gw.test/v1','k','openai',TRUE,NULL,TRUE,NULL,'gw-1')`);
    await pool.query(`INSERT INTO settings VALUES ('model_sync_enabled', 'true'::jsonb), ('model_sync_interval_sec', '3600'::jsonb)`);

    fetchCalls.length = 0;
    await sync.runDueModelSyncs();
    assert.deepEqual(fetchCalls.sort(), ['p-due'], '仅到期且已开启的全局供应商执行');

    await pool.query("UPDATE providers SET model_sync_last_checked_at = NOW() - INTERVAL '2 hours' WHERE id='p-fresh'");
    fetchCalls.length = 0;
    await sync.runDueModelSyncs();
    assert.deepEqual(fetchCalls.sort(), ['p-fresh'], '超过间隔后到期执行');

    await pool.query("UPDATE settings SET value='false'::jsonb WHERE key='model_sync_enabled'");
    await pool.query("UPDATE providers SET model_sync_last_checked_at=NULL WHERE id='p-due'");
    fetchCalls.length = 0;
    await sync.runDueModelSyncs();
    assert.deepEqual(fetchCalls, [], '全局开关关闭时整体不执行');

    console.log('AUTO_SYNC_ADD_DISABLE_METADATA_OK');
    console.log('AUTO_SYNC_FAILURE_NO_LOCAL_CHANGE_OK');
    console.log('SCHEDULER_DUE_FILTER_OK');
  } finally {
    await pool.end();
    cluster.stop();
  }
});
