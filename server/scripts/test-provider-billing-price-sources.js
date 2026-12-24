'use strict';
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');
const fs = require('node:fs');
const path = require('node:path');
const { saveQuotes, selectQuote, refreshConfiguredPriceSources, clearProviderPriceSource } = require('../utils/automatic-billing-rates');
async function main() {
  const cluster = createIsolatedPostgres('provider-billing-prices');
  const pool = new Pool({ ...cluster.connection, max: 3 });
  try {
    await cluster.assertIsolation(pool);
    await pool.query("CREATE TABLE providers(id varchar(100) PRIMARY KEY, name text, enabled boolean DEFAULT TRUE, billing_rates_url text DEFAULT '', billing_rates_parser text DEFAULT '', api_key text DEFAULT '', api_keys jsonb, api_key_select_mode text, key_mode text DEFAULT 'fixed', models_dev_provider_id text); CREATE TABLE models(id varchar(100) PRIMARY KEY, name text, upstream_model_id text, provider text, enabled boolean DEFAULT TRUE, model_multiplier numeric DEFAULT 1, cache_multiplier numeric DEFAULT 1, image_ratio numeric DEFAULT 1, billing_mode varchar(20) DEFAULT 'ratio', model_price real DEFAULT 0)");
    await pool.query('CREATE TABLE settings(key text PRIMARY KEY,value jsonb,updated_at timestamptz DEFAULT now()); CREATE TABLE usage_records(model_id text,prompt_tokens bigint,completion_tokens bigint,cached_tokens bigint,image_tokens bigint,weighted_tokens bigint,request_type text,created_at timestamptz DEFAULT now())');
    const source = require('node:fs').readFileSync(require.resolve('../db/migrations/billing-rates'), 'utf8');
    const body = source.slice(source.indexOf('async function ensureBillingRatesSchema('), source.indexOf('\n}\n') + 3);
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
    await clearProviderPriceSource(pool, 'provider-a');
    assert.equal((await pool.query("SELECT COUNT(*) AS count FROM billing_rate_quotes WHERE source='p:provider-a'")).rows[0].count, '0');
    assert.equal((await pool.query("SELECT COUNT(*) AS count FROM billing_rate_source_status WHERE source='p:provider-a'")).rows[0].count, '0');

    // Both provider deletion routes must clear source status in addition to cascade-deleted quotes.
    for (const file of ['routes/admin/provider-accounts.js', 'routes/user/providers/providers.js']) {
      const source = fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
      const start = source.indexOf("router.delete('/providers/:id',");
      assert.ok(start >= 0, file);
      const end = source.indexOf('\n});', start);
      assert.match(source.slice(start, end), /clearProviderPriceSource\([^\n]*providerId/, file);
    }
    const toggleSource = fs.readFileSync(path.resolve(__dirname, '../routes/admin/provider-accounts.js'), 'utf8');
    const toggleStart = toggleSource.indexOf("router.post('/providers/:id/toggle-enabled',");
    const toggleEnd = toggleSource.indexOf('\n});', toggleStart);
    const toggleBlock = toggleSource.slice(toggleStart, toggleEnd);
    assert.match(toggleBlock, /clearProviderPriceSource\(pool, req\.params\.id\)/);
    assert.match(toggleBlock, /refreshConfiguredPriceSources\(pool, \{ providerId: req\.params\.id \}\)/);
    const userProvidersSource = fs.readFileSync(path.resolve(__dirname, '../routes/user/providers/providers.js'), 'utf8');
    assert.match(userProvidersSource, /if \(colNames\.includes\('billing_rates_url'\)\)[\s\S]*?insertCols\.push\('billing_rates_url'\)/);
    assert(userProvidersSource.includes("updates.push(`billing_rates_url = $${paramIndex++}`)"));
    assert.match(userProvidersSource, /refreshConfiguredPriceSources\(pool, \{ providerId \}\)/);
    assert.match(userProvidersSource, /billing_rates_url: row\.billing_rates_url \|\| ''/);
    const form = fs.readFileSync(path.resolve(__dirname, '../../public/pages/console.html'), 'utf8');
    const script = fs.readFileSync(path.resolve(__dirname, '../../public/js/app/my-upstream.js'), 'utf8');
    assert.match(form, /id="editProviderBillingRatesUrl"/);
    assert.match(script, /billing_rates_url = document\.getElementById\('editProviderBillingRatesUrl'\)\.value\.trim\(\)/);

    // Automatic-model fields must stay protected on all user-facing model mutation paths.
    const userModelsSource = fs.readFileSync(path.resolve(__dirname, '../routes/user/models.js'), 'utf8');
    assert.match(userModelsSource, /image_ratio = CASE\s+WHEN automatic_billing_rates_enabled THEN image_ratio\s+ELSE \$16/);
    assert.match(userModelsSource, /model_multiplier = CASE\s+WHEN automatic_billing_rates_enabled THEN model_multiplier\s+ELSE \$20/);
    assert.match(userModelsSource, /cache_multiplier = CASE\s+WHEN automatic_billing_rates_enabled THEN cache_multiplier/);
    console.log('PROVIDER_BILLING_PRICE_SOURCES_OK');
  } finally { await pool.end(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
