'use strict';

const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');
const migrationSource = require('node:fs').readFileSync(require.resolve('../db/migrations/billing-rates'), 'utf8');
const { calculateModelTargets } = require('../utils/automatic-billing-rates');
const { mergeBillingRateQuotes } = require('../routes/user/library/shared');

async function main() {
  const cluster = createIsolatedPostgres('billing-rates');
  const pool = new Pool({ ...cluster.connection, max: 4 });
  try {
    const ensureBillingRatesSchema = new Function('pool', 'Logger', `${migrationSource.slice(migrationSource.indexOf('async function ensureBillingRatesSchema()'), migrationSource.indexOf('\n}\n') + 3)}; return ensureBillingRatesSchema;`)({ query: (...args) => pool.query(...args) }, {});
    await cluster.assertIsolation(pool);
    await pool.query(`
      CREATE TABLE models (id varchar(100) PRIMARY KEY, name text, upstream_model_id text, provider text, enabled boolean DEFAULT TRUE, model_multiplier numeric(14,6) DEFAULT 1, cache_multiplier numeric(8,4) DEFAULT 1, image_ratio numeric(8,4) DEFAULT 1);
      CREATE TABLE providers (id text PRIMARY KEY, models_dev_provider_id text);
      CREATE TABLE settings (key text PRIMARY KEY, value jsonb, updated_at timestamptz DEFAULT now());
      CREATE TABLE usage_records (model_id varchar(100), prompt_tokens bigint, completion_tokens bigint, cached_tokens bigint, image_tokens bigint, weighted_tokens bigint, request_type text, created_at timestamptz DEFAULT now());
    `);
    await ensureBillingRatesSchema(pool);
    await ensureBillingRatesSchema(pool);
    await pool.query(`
      INSERT INTO models(id,name,upstream_model_id,image_ratio) VALUES ('m1','Model 1','upstream-1',2);
      INSERT INTO settings(key,value) VALUES ('billing_rates_enabled','false'::jsonb);
      INSERT INTO billing_rate_exchange_rates(currency,cny_per_unit,source,fetched_at) VALUES ('USD',7,'test',NOW());
      INSERT INTO billing_rate_quotes(model_id,source,upstream_model_id,currency,unit,input_price,output_price,fetched_at) VALUES
        ('m1','official','upstream-1','CNY','per_million_tokens',2,4,NOW()),
        ('m1','openrouter','upstream-1','USD','per_token',0.000003,0.00001,NOW());
      INSERT INTO usage_records(model_id,prompt_tokens,completion_tokens,cached_tokens,image_tokens,weighted_tokens,request_type)
        VALUES ('m1',1000000,0,0,500000,1500000,'chat');
    `);
    const quoteResult = await pool.query(`
      SELECT COALESCE(brq.quotes,'[]'::jsonb) AS quotes FROM models m
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(jsonb_build_object('source',q.source,'currency',q.currency,'unit',q.unit,'input_price',q.input_price,'output_price',q.output_price,'fetched_at',q.fetched_at) ORDER BY q.source) AS quotes
        FROM (SELECT DISTINCT ON(source) source,currency,unit,input_price,output_price,fetched_at FROM billing_rate_quotes
          WHERE model_id=m.id AND fetched_at >= NOW()-INTERVAL '14 days' ORDER BY source,fetched_at DESC) q
      ) brq ON TRUE WHERE m.id='m1'
    `);
    assert.deepEqual(quoteResult.rows[0].quotes.map(quote => quote.source), ['official','openrouter']);
    const responseDetails = mergeBillingRateQuotes({ input_price_cny_per_million: 2 }, quoteResult.rows[0].quotes);
    assert.equal(responseDetails.input_price_cny_per_million, 2);
    assert.deepEqual(responseDetails.quotes.map(quote => quote.source), ['official','openrouter']);
    const [preview] = await calculateModelTargets(pool, { billing_rates_window_days: 30, billing_rates_max_change_percent: 10 });
    assert.equal(preview.status, 'ready');
    assert.equal(preview.quotes.length, 2);
    assert.ok(Math.abs(preview.target_multiplier - 4 / 3) < Number.EPSILON * 2);
    assert.equal((await pool.query("SELECT automatic_billing_rates_managed FROM models WHERE id='m1'")).rows[0].automatic_billing_rates_managed, false);
    console.log('AUTOMATIC_BILLING_RATES_POSTGRES_OK');
  } finally {
    await pool.end();
    cluster.stop();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
