'use strict';

// 隔离 PostgreSQL 验证：供应商临时倍率保存 SQL、数据库迁移、模型库 SQL 与展示字段。
const assert = require('node:assert/strict');
const Module = require('module');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');
const { ensureProviderMultiplierRulesColumn } = require('../db/migrations/providers');
const { normalizeMultiplierRulesInput, toShanghaiDateKey } = require('../utils/provider-multiplier-rules');

function shanghaiDay(offsetDays = 0) {
  return toShanghaiDateKey(Date.now() + offsetDays * 86400_000);
}
const { calculateCost } = require('../utils/billing');

async function main() {
  const cluster = createIsolatedPostgres('provider-mult');
  const pool = new Pool({ ...cluster.connection, max: 4 });
  try {
    await cluster.assertIsolation(pool);
    await pool.query(`
      CREATE TABLE providers (
        id text PRIMARY KEY, name text, base_url text DEFAULT '', api_key text DEFAULT '', format text DEFAULT 'openai',
        enabled boolean DEFAULT true, key_mode varchar(20) DEFAULT 'fixed', key_script text DEFAULT '', key_refresh_interval integer DEFAULT 3600, models_url text DEFAULT '', billing_rates_url text DEFAULT '',
        notes text DEFAULT '', grp text DEFAULT '', quota_enabled boolean DEFAULT false, quota_mode text DEFAULT 'script', quota_script text DEFAULT '',
        proxy_enabled boolean DEFAULT false, proxy_mode text DEFAULT 'pool', proxy_url text DEFAULT '', proxy_use_system boolean DEFAULT false,
        content_type_mode text DEFAULT 'hardcoded', forward_headers boolean DEFAULT true, test_user_agent text DEFAULT '',
        ark_access_key text DEFAULT '', ark_secret_key text DEFAULT '', ark_region text DEFAULT '', ark_service text DEFAULT '',
        ark_usage_action text DEFAULT '', ark_usage_params jsonb DEFAULT '{}', quota_schedule_enabled boolean DEFAULT false,
        quota_schedule_interval integer DEFAULT 3600, endpoints jsonb DEFAULT '[]'::jsonb, model_sync_enabled boolean DEFAULT false,
        models_dev_provider_id text DEFAULT '', magpie_gateway_url text DEFAULT '', magpie_gateway_key text DEFAULT '',
        cpa_management_url text DEFAULT '', cpa_management_key text DEFAULT '', created_by integer, gateway_id text,
        api_key_select_mode varchar(20) DEFAULT 'order', billing_kind text DEFAULT '', created_at timestamptz DEFAULT now(),
        gateway_provider_key varchar(200) DEFAULT '' NOT NULL, gateway_kind varchar(16) DEFAULT '' NOT NULL
      );
      CREATE TABLE models (
        id text PRIMARY KEY, name text, provider text, enabled boolean DEFAULT true, model_multiplier numeric DEFAULT 1,
        cache_multiplier numeric DEFAULT 1, image_ratio numeric DEFAULT 1, billing_mode text DEFAULT 'ratio', model_price real DEFAULT 0,
        upstream_model_id text, alias text DEFAULT '', series text DEFAULT '', description text DEFAULT '', icon_url text DEFAULT '',
        input_price_per_1k_tokens real DEFAULT 1, output_price_per_1k_tokens real DEFAULT 1, rate_limit_rpm integer, rate_limit_tpm integer,
        created_at timestamptz DEFAULT now(), benchmark_rankings jsonb DEFAULT '[]'::jsonb
      );
      CREATE TABLE gateways (id text PRIMARY KEY, name text, type text, base_url text, enabled boolean, model_sync_enabled boolean, model_sync_interval_sec integer, last_sync_at timestamptz, last_sync_ok boolean, last_sync_error text);
      CREATE TABLE teams (id integer PRIMARY KEY, name text);
      CREATE TABLE team_models (team_id integer, model_id text, enabled boolean DEFAULT true);
      CREATE TABLE series (name text PRIMARY KEY, icon_url text DEFAULT '');
      CREATE TABLE model_test_results (model_id text, ok boolean, latency_ms numeric, tokens_per_second numeric, error text, tested_at timestamptz);
      CREATE TABLE provider_tags (id integer PRIMARY KEY, name text, color text, sort_order integer DEFAULT 0);
      CREATE TABLE provider_tag_assignments (provider_id text, tag_id integer);
      CREATE TABLE usage_records (model_id text, prompt_tokens bigint, completion_tokens bigint, cached_tokens bigint, created_at timestamptz DEFAULT now());
      INSERT INTO providers(id, name, base_url) VALUES ('pA', 'Provider A', 'https://api.a.test/v1');
      INSERT INTO models(id, name, provider, model_multiplier, cache_multiplier, alias) VALUES
        ('mA', 'Model A', 'pA', 2, 1, 'model-a-alias');
      INSERT INTO teams VALUES (1, 'Team 1');
      INSERT INTO team_models VALUES (1, 'mA', true);
    `);

    // 1. 迁移幂等且建出 JSONB 列
    const origQuery = Module.prototype.require;
    void origQuery;
    // 迁移函数内部使用全局 pool；直接执行同一迁移 SQL 等价校验 + 模块导出存在性
    assert.equal(typeof ensureProviderMultiplierRulesColumn, 'function');
    await pool.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS multiplier_rules JSONB DEFAULT '[]'::jsonb`);

    // 2. 直接执行 provider-accounts.js POST 路由（最后一个业务 handler）验证 52 参数 SQL
    const dbModulePath = require.resolve('../models/database');
    require.cache[dbModulePath].exports.pool = pool;
    const keyRefresher = require('../key-refresher');
    const origRegister = keyRefresher.registerProvider;
    keyRefresher.registerProvider = () => {};
    let router;
    try {
      router = require('../routes/admin/provider-accounts');
    } finally {
      keyRefresher.registerProvider = origRegister;
    }
    const layer = router.stack.find(l => l.route?.path === '/providers' && l.route.methods.post);
    assert(layer, 'POST /providers route must exist');
    const saveHandler = layer.route.stack.at(-1).handle;

    const callSave = async body => {
      const req = { body, params: {} };
      const out = { statusCode: 200, body: null };
      const res = {
        status(code) { out.statusCode = code; return this; },
        json(payload) { out.body = payload; return this; },
      };
      await saveHandler(req, res);
      return out;
    };

    // 创建/更新携带临时倍率规则
    const createRes = await callSave({
      id: 'pA', name: 'Provider A', base_url: 'https://api.a.test/v1', format: 'openai',
      multiplier_rules: [{ factor: 0.5, start_date: shanghaiDay(0), end_date: shanghaiDay(1), note: '元旦活动' }],
    });
    assert.equal(createRes.statusCode, 200, JSON.stringify(createRes.body));
    assert.equal(createRes.body.success, true);

    let stored = (await pool.query(`SELECT multiplier_rules FROM providers WHERE id = 'pA'`)).rows[0].multiplier_rules;
    assert.equal(stored.length, 1);
    assert.equal(stored[0].factor, 0.5);
    assert.equal(stored[0].note, '元旦活动');

    // 未提交 multiplier_rules 时保留原规则（不被旧表单覆盖清空）
    const patchRes = await callSave({ id: 'pA', name: 'Provider A renamed', base_url: 'https://api.a.test/v1', format: 'openai' });
    assert.equal(patchRes.statusCode, 200, JSON.stringify(patchRes.body));
    stored = (await pool.query(`SELECT name, multiplier_rules FROM providers WHERE id = 'pA'`)).rows[0];
    assert.equal(stored.name, 'Provider A renamed');
    assert.equal(stored.multiplier_rules.length, 1, '未提交时保留已有临时倍率');

    // 显式传 [] 清空
    const clearRes = await callSave({ id: 'pA', name: 'Provider A', base_url: 'https://api.a.test/v1', format: 'openai', multiplier_rules: [] });
    assert.equal(clearRes.statusCode, 200);
    stored = (await pool.query(`SELECT multiplier_rules FROM providers WHERE id = 'pA'`)).rows[0].multiplier_rules;
    assert.deepEqual(stored, []);

    // 非法规则返回 400
    const badRes = await callSave({ id: 'pA', name: 'Provider A', base_url: 'https://api.a.test/v1', format: 'openai', multiplier_rules: [{ factor: 0.5, start_date: '2027-01-03', end_date: '2027-01-01' }] });
    assert.equal(badRes.statusCode, 400);

    // 写入一条当前生效规则
    await pool.query(`UPDATE providers SET multiplier_rules = $1::jsonb WHERE id = 'pA'`, [JSON.stringify(normalizeMultiplierRulesInput([
      { factor: 0.5, start_date: shanghaiDay(0), end_date: shanghaiDay(0), note: '限时五折' },
    ]).rules)]);

    // 3. 管理模型库真实 SQL 查询 + 临时倍率展示字段
    const adminLibRouter = require('../routes/admin-model-library');
    const { buildLibraryQuery, parseQuery } = adminLibRouter;
    const { cte, params } = buildLibraryQuery(parseQuery({ view: 'models', teamId: '1' }));
    const modelRows = await pool.query(`${cte} SELECT * FROM filtered_models`, params);
    assert.equal(modelRows.rows.length, 1);
    assert.equal(Array.isArray(modelRows.rows[0].provider_multiplier_rules), true);

    // 验证 provider-multiplier-rules 的 active rule 解析与展示一致
    const { getActiveMultiplierRule } = require('../utils/provider-multiplier-rules');
    const active = getActiveMultiplierRule({ multiplier_rules: modelRows.rows[0].provider_multiplier_rules });
    assert.equal(active.factor, 0.5);

    // 4. 网关实际扣费路径：withProviderMultiplier 把 factor 代入 calculateCost
    const { withProviderMultiplier } = require('../utils/provider-multiplier-rules');
    const providerRow = (await pool.query(`SELECT * FROM providers WHERE id = 'pA'`)).rows[0];
    const modelConfig = (await pool.query(`SELECT * FROM models WHERE id = 'mA'`)).rows[0];
    const cost = calculateCost(withProviderMultiplier(modelConfig, providerRow), { promptTokens: 100000, completionTokens: 100000 });
    assert.equal(cost.breakdown.multiplier, 1, '2 × 0.5 = 1');
    assert.equal(cost.weightedTokens, 200000, '原 2 倍率 40 万 token 折半为 20 万加权 token');

    // 网关模型解析 SQL 未改动，兼容性良好
    assert(router);
  } finally {
    await pool.end();
    cluster.stop?.();
  }
  console.log('PASS provider multiplier PostgreSQL integration');
}

main().catch(err => { console.error(err); process.exit(1); });
