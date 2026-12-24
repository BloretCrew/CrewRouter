'use strict';

const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');
const {
  refreshModelAliases,
  calculateModelTargets,
  readSettings,
  getPreviewInputFingerprint,
  applyPreview,
  saveQuotes,
} = require('../utils/automatic-billing-rates');
const { calculateCost } = require('../utils/billing');
const { ensureBillingRatesSchema } = require('../db/migrations/billing-rates');

async function main() {
  const cluster = createIsolatedPostgres('billing-aliases');
  const pool = new Pool({ ...cluster.connection, max: 4 });
  try {
    await cluster.assertIsolation(pool);
    await pool.query(`
      CREATE TABLE models (id varchar(100) PRIMARY KEY, name text, alias text DEFAULT '', series text DEFAULT '', icon_url text DEFAULT '', upstream_model_id text, provider text, enabled boolean DEFAULT TRUE, model_multiplier numeric(14,6) DEFAULT 1, cache_multiplier numeric(8,4) DEFAULT 1, image_ratio numeric(8,4) DEFAULT 1, billing_mode varchar(20) DEFAULT 'ratio', model_price real DEFAULT 0);
      CREATE TABLE providers (id text PRIMARY KEY, name text, base_url text DEFAULT '', enabled boolean DEFAULT TRUE, billing_rates_url text DEFAULT '', billing_rates_parser text DEFAULT '', api_key text DEFAULT '', api_keys jsonb, api_key_select_mode text DEFAULT 'order', key_mode text DEFAULT 'fixed', models_dev_provider_id text);
      CREATE TABLE settings (key text PRIMARY KEY, value jsonb, updated_at timestamptz DEFAULT now());
      CREATE TABLE usage_records (model_id varchar(100), prompt_tokens bigint, completion_tokens bigint, cached_tokens bigint, image_tokens bigint, weighted_tokens bigint, request_type text, created_at timestamptz DEFAULT now());
    `);
    await ensureBillingRatesSchema(pool);
    await pool.query(`
      INSERT INTO providers(id,name,billing_rates_url) VALUES ('p1','Provider 1','https://prices.example/p1.json');
      INSERT INTO models(id,name,upstream_model_id,provider) VALUES
        ('m_ref','Reference target','vendor/target','p1'),
        ('m_alias','Reference alias','auto/target','p1'),
        ('m_alias_fixed','Fixed call alias','custom-call','p1'),
        ('m_alias_token','Fixed token alias','custom-token','p1'),
        ('m_provider_fixed','Provider fixed','kling-v3','p1');
      INSERT INTO billing_rate_exchange_rates(currency,cny_per_unit,source,fetched_at) VALUES ('USD',7,'test',NOW());
      INSERT INTO settings(key,value) VALUES ('billing_rates_enabled','false'::jsonb);
    `);
    await saveQuotes(pool, { id: 'p:p1', provider_id: 'p1' }, {
      quotes: [
        { model_id: 'm_ref', upstream_model_id: 'vendor/target', currency: 'CNY', unit: 'per_million_tokens', input: 2, output: 4, cached_input: 1, image_input: null },
        { model_id: 'm_provider_fixed', upstream_model_id: 'kling-v3', currency: 'USD', unit: 'per_call', pricing_mode: 'fixed', fixed_unit: 'call', fixed_price: 1.68, input: 0, output: 0, cached_input: null, image_input: null },
      ],
      status: 'ok', error: null,
    });
    await pool.query(`
      INSERT INTO billing_rate_model_aliases(model_id,mode,reference_source,reference_model_id,currency,unit,pricing_mode,enabled)
        VALUES ('m_alias','reference','p:p1','vendor/target','USD','per_million_tokens','token',TRUE);
      INSERT INTO billing_rate_model_aliases(model_id,mode,currency,unit,pricing_mode,fixed_unit,fixed_price,enabled)
        VALUES ('m_alias_fixed','fixed','USD','per_call','fixed','call',0.3,TRUE);
      INSERT INTO billing_rate_model_aliases(model_id,mode,currency,unit,pricing_mode,input_price,output_price,cached_input_price,enabled)
        VALUES ('m_alias_token','fixed','USD','per_million_tokens','token',2,10,0.5,TRUE);
    `);
    const refresh = await refreshModelAliases(pool);
    assert.ok(refresh.updatedSources.includes('alias'));
    const aliasQuotes = await pool.query("SELECT model_id,source,pricing_mode,fixed_unit,fixed_price,input_price,output_price,cached_input_price FROM billing_rate_quotes WHERE source='alias' ORDER BY model_id");
    assert.deepEqual(aliasQuotes.rows.map(row => row.model_id), ['m_alias', 'm_alias_fixed', 'm_alias_token']);
    const refQuote = aliasQuotes.rows.find(row => row.model_id === 'm_alias');
    assert.equal(refQuote.input_price, '2.0000000000');
    assert.equal(refQuote.cached_input_price, '1.0000000000');
    const fixedQuote = aliasQuotes.rows.find(row => row.model_id === 'm_alias_fixed');
    assert.equal(fixedQuote.pricing_mode, 'fixed');
    assert.equal(fixedQuote.fixed_unit, 'call');
    assert.equal(fixedQuote.fixed_price, '0.3000000000');
    const tokenQuote = aliasQuotes.rows.find(row => row.model_id === 'm_alias_token');
    assert.equal(tokenQuote.input_price, '2.0000000000');

    const targets = await calculateModelTargets(pool, { billing_rates_window_days: 30, billing_rates_max_change_percent: 10 });
    const aliasTarget = targets.find(item => item.model_id === 'm_alias');
    assert.equal(aliasTarget.status, 'ready');
    assert.equal(aliasTarget.source, 'alias');
    assert.equal(aliasTarget.proposed_multiplier, 3);
    const aliasFixedTarget = targets.find(item => item.model_id === 'm_alias_fixed');
    assert.equal(aliasFixedTarget.status, 'ready');
    assert.equal(aliasFixedTarget.pricing_mode, 'fixed');
    assert.equal(aliasFixedTarget.fixed_unit, 'call');
    assert.equal(aliasFixedTarget.fixed_price, 0.3);
    assert.equal(aliasFixedTarget.fixed_price_cny, 2.1);
    const providerFixedTarget = targets.find(item => item.model_id === 'm_provider_fixed');
    assert.equal(providerFixedTarget.status, 'ready');
    assert.equal(providerFixedTarget.pricing_mode, 'fixed');
    assert.equal(providerFixedTarget.source, 'p:p1');
    assert.equal(providerFixedTarget.fixed_price, 1.68);

    const settings = await readSettings(pool);
    const preview = {
      generated_at: 'test-alias-preview',
      input_fingerprint: await getPreviewInputFingerprint(pool, settings),
      models: targets.filter(item => ['m_alias', 'm_alias_fixed'].includes(item.model_id)),
    };
    await pool.query("INSERT INTO settings(key,value) VALUES ('billing_rates_pending_preview',$1::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [JSON.stringify(preview)]);
    const applied = await applyPreview(pool, preview, true);
    assert.equal(applied.applied, 2);
    const fixedRow = (await pool.query("SELECT billing_mode,model_price,fixed_billing_unit,automatic_billing_rates_enabled,automatic_billing_rates_managed FROM models WHERE id='m_alias_fixed'")).rows[0];
    assert.equal(fixedRow.billing_mode, 'fixed');
    assert.equal(fixedRow.fixed_billing_unit, 'call');
    assert.equal(Number(fixedRow.model_price), 2.1);
    assert.equal(fixedRow.automatic_billing_rates_enabled, true);
    assert.equal(fixedRow.automatic_billing_rates_managed, true);
    const cost = calculateCost(fixedRow, {}, {});
    assert.equal(cost.pointsCost, 2.1);
    const aliasRow = (await pool.query("SELECT model_multiplier,automatic_billing_rates_enabled,billing_mode FROM models WHERE id='m_alias'")).rows[0];
    assert.equal(Number(aliasRow.model_multiplier), 3);
    assert.equal(aliasRow.billing_mode, 'ratio');
    console.log('BILLING_RATE_ALIASES_POSTGRES_OK');
  } finally {
    await pool.end();
    cluster.stop();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
