'use strict';
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');
const { saveQuotes, selectQuote, refreshConfiguredPriceSources } = require('../utils/automatic-billing-rates');
async function main() {
  const cluster = createIsolatedPostgres('provider-billing-prices');
  const pool = new Pool({ ...cluster.connection, max: 3 });
  try {
    await cluster.assertIsolation(pool);
    await pool.query("CREATE TABLE providers(id varchar(100) PRIMARY KEY, name text, enabled boolean DEFAULT TRUE, billing_rates_url text DEFAULT '', api_key text DEFAULT '', api_keys jsonb, api_key_select_mode text, models_dev_provider_id text); CREATE TABLE models(id varchar(100) PRIMARY KEY, name text, upstream_model_id text, provider text, enabled boolean DEFAULT TRUE, model_multiplier numeric DEFAULT 1, cache_multiplier numeric DEFAULT 1, image_ratio numeric DEFAULT 1)");
    await pool.query('CREATE TABLE settings(key text PRIMARY KEY,value jsonb,updated_at timestamptz DEFAULT now()); CREATE TABLE usage_records(model_id text,prompt_tokens bigint,completion_tokens bigint,cached_tokens bigint,image_tokens bigint,weighted_tokens bigint,request_type text,created_at timestamptz DEFAULT now())');
    const source = require('node:fs').readFileSync(require.resolve('../db/migrations/billing-rates'), 'utf8');
    const body = source.slice(source.indexOf('async function ensureBillingRatesSchema()'), source.indexOf('\n}\n') + 3);
    const ensureSchema = new Function('pool', body + '; return ensureBillingRatesSchema;')({ query: (...args) => pool.query(...args) });
    await ensureSchema();
    await pool.query("INSERT INTO providers(id,name,billing_rates_url) VALUES ('provider-a','Provider A','https://prices.example/a.json'),('provider-b','Provider B','https://prices.example/b.json'); INSERT INTO models(id,name,upstream_model_id,provider) VALUES ('model-a','Model A','up-a','provider-a'),('model-b','Model B','up-b','provider-b')");
    const quote = (model_id, upstream_model_id, input) => ({ model_id, upstream_model_id, currency: 'CNY', unit: 'per_million_tokens', input, output: input + 2 });
    await saveQuotes(pool, { id: 'p:provider-a', provider_id: 'provider-a' }, { status: 'ok', quotes: [quote('model-a', 'up-a', 2)] });
    await saveQuotes(pool, { id: 'p:provider-b', provider_id: 'provider-b' }, { status: 'ok', quotes: [quote('model-b', 'up-b', 3)] });
    await saveQuotes(pool, { id: 'p:provider-a', provider_id: 'provider-a' }, { status: 'ok', quotes: [quote('model-a', 'up-a', 7)] });
    const rows = await pool.query('SELECT model_id,provider_id,input_price FROM billing_rate_quotes ORDER BY model_id');
    assert.deepEqual(rows.rows.map(row => [row.model_id, row.provider_id, Number(row.input_price)]), [['model-a','provider-a',7],['model-b','provider-b',3]]);
    const fetchedSources = [];
    const refreshed = await refreshConfiguredPriceSources(pool, { fetchSource: async (source, _settings, models) => {
      fetchedSources.push([source.id, models.map(model => model.id)]);
      return { status: 'ok', error: null, quotes: models.map(model => quote(model.id, model.upstream_model_id, source.provider_id === 'provider-a' ? 11 : 13)) };
    } });
    assert.deepEqual(fetchedSources, [['p:provider-a',['model-a']],['p:provider-b',['model-b']]]);
    assert.deepEqual(refreshed.updatedSources, ['p:provider-a','p:provider-b']);
    const refreshedRows = await pool.query('SELECT provider_id,input_price FROM billing_rate_quotes ORDER BY provider_id');
    assert.deepEqual(refreshedRows.rows.map(row => [row.provider_id, Number(row.input_price)]), [['provider-a',11],['provider-b',13]]);
    const chosen = selectQuote([{ source: 'models_dev', currency: 'CNY', input_price: 1, output_price: 2, fetched_at: new Date() }, { source: 'p:provider-a', provider_id: 'provider-a', currency: 'CNY', input_price: 7, output_price: 9, fetched_at: new Date() }], new Map([['CNY',{rate:1}]]));
    assert.equal(chosen.quote.source, 'p:provider-a');
    console.log('PROVIDER_BILLING_PRICE_SOURCES_OK');
  } finally { await pool.end(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
