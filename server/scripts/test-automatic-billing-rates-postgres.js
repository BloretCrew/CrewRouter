'use strict';

const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');
const migrationSource = require('node:fs').readFileSync(require.resolve('../db/migrations/billing-rates'), 'utf8');
const modelLibrarySource = require('node:fs').readFileSync(require.resolve('../routes/user/library/models'), 'utf8');
const modelDetailsSource = require('node:fs').readFileSync(require.resolve('../routes/user/library/details'), 'utf8');
const { calculateModelTargets, runScheduledUpdate, readSettings, syncPriceQuotes, refreshConfiguredPriceSources, buildPreview, applyPreview, getPreviewInputFingerprint } = require('../utils/automatic-billing-rates');
const { saveQuotes } = require('../utils/automatic-billing-rates');
const { mergeBillingRateQuotes } = require('../routes/user/library/shared');

async function main() {
  const cluster = createIsolatedPostgres('billing-rates');
  const pool = new Pool({ ...cluster.connection, max: 4 });
  try {
    const ensureBillingRatesSchema = new Function('pool', 'Logger', `${migrationSource.slice(migrationSource.indexOf('async function ensureBillingRatesSchema('), migrationSource.indexOf('\n}\n') + 3)}; return ensureBillingRatesSchema;`)({ query: (...args) => pool.query(...args) }, {});
    await cluster.assertIsolation(pool);
    await pool.query(`
      CREATE TABLE models (id varchar(100) PRIMARY KEY, name text, alias text DEFAULT '', series text DEFAULT '', icon_url text DEFAULT '', upstream_model_id text, provider text, enabled boolean DEFAULT TRUE, model_multiplier numeric(14,6) DEFAULT 1, cache_multiplier numeric(8,4) DEFAULT 1, image_ratio numeric(8,4) DEFAULT 1, billing_mode varchar(20) DEFAULT 'ratio', model_price real DEFAULT 0);
      CREATE TABLE providers (id text PRIMARY KEY, name text, base_url text DEFAULT '', enabled boolean DEFAULT TRUE, billing_rates_url text DEFAULT '', billing_rates_parser text DEFAULT '', api_key text DEFAULT '', api_keys jsonb, api_key_select_mode text DEFAULT 'order', key_mode text DEFAULT 'fixed', models_dev_provider_id text);
      CREATE TABLE settings (key text PRIMARY KEY, value jsonb, updated_at timestamptz DEFAULT now());
      CREATE TABLE usage_records (model_id varchar(100), prompt_tokens bigint, completion_tokens bigint, cached_tokens bigint, image_tokens bigint, weighted_tokens bigint, request_type text, created_at timestamptz DEFAULT now());
    `);
    await ensureBillingRatesSchema(pool);
    await ensureBillingRatesSchema(pool);
    assert.ok((await pool.query("SELECT 1 FROM information_schema.columns WHERE table_name='billing_rate_source_status' AND column_name='last_attempt_at'")).rows.length, 'source schema migration adds latest attempt timestamp');
    await pool.query("INSERT INTO billing_rate_source_status(source,status,last_checked_at,quote_count) VALUES ('official','not_configured',NOW(),0),('channel','not_configured',NOW(),0)");
    await ensureBillingRatesSchema(pool);
    assert.equal((await pool.query("SELECT COUNT(*)::int AS count FROM billing_rate_source_status WHERE source IN ('official','channel')")).rows[0].count, 0, 'schema migration removes legacy global source rows');
    await saveQuotes(pool, { id: 'first_failure' }, { quotes: [], status: 'error', error: 'first attempt failed' });
    const firstFailureStatus = await pool.query("SELECT last_checked_at,last_attempt_at FROM billing_rate_source_status WHERE source='first_failure'");
    assert.equal(firstFailureStatus.rows[0].last_checked_at, null, 'first failed attempt does not claim a successful check');
    assert.ok(firstFailureStatus.rows[0].last_attempt_at instanceof Date, 'first failed attempt records retry time');
    await pool.query(`
      INSERT INTO providers(id,name,billing_rates_url,api_key,models_dev_provider_id) VALUES
        ('p1','Provider 1','https://prices.example/p1.json','test-key',''),
        ('p2','Provider 2','','','');
      INSERT INTO models(id,name,upstream_model_id,provider,image_ratio) VALUES ('m1','Model 1','upstream-1','p1',2);
      INSERT INTO settings(key,value) VALUES ('billing_rates_enabled','false'::jsonb);
      INSERT INTO billing_rate_exchange_rates(currency,cny_per_unit,source,fetched_at) VALUES ('USD',7,'test',NOW());
      INSERT INTO billing_rate_quotes(model_id,source,provider_id,upstream_model_id,currency,unit,input_price,output_price,fetched_at) VALUES
        ('m1','p:p1','p1','upstream-1','CNY','per_million_tokens',2,4,NOW());
      UPDATE billing_rate_quotes SET cached_input_price=1 WHERE model_id='m1' AND source='p:p1';
      INSERT INTO billing_rate_quotes(model_id,source,provider_id,upstream_model_id,currency,unit,input_price,output_price,fetched_at) VALUES
        ('m1','openrouter',NULL,'upstream-1','USD','per_token',0.000003,0.00001,NOW());
      INSERT INTO usage_records(model_id,prompt_tokens,completion_tokens,cached_tokens,image_tokens,weighted_tokens,request_type)
        VALUES ('m1',1000000,0,0,500000,1500000,'chat');
    `);
    await pool.query(`
      INSERT INTO models(id,name,upstream_model_id,provider,model_multiplier,automatic_billing_rates_enabled,automatic_billing_rates_managed) VALUES ('m_disabled','Disabled rate model','upstream-disabled','p1',1.25,TRUE,TRUE);
      INSERT INTO billing_rate_source_status(source,status,last_checked_at,last_attempt_at,quote_count) VALUES ('p:p1','error',NOW()-INTERVAL '20 minutes',NOW()-INTERVAL '20 minutes',1);
      INSERT INTO billing_rate_quotes(model_id,source,provider_id,upstream_model_id,currency,unit,input_price,output_price,fetched_at)
        VALUES ('m_disabled','p:p1','p1','upstream-disabled','CNY','per_million_tokens',2,4,NOW()-INTERVAL '8 days');
    `);
    const multiplierBeforeDisabledSync = (await pool.query("SELECT model_multiplier FROM models WHERE id='m_disabled'")).rows[0].model_multiplier;
    const disabledSync = await syncPriceQuotes(pool, { fetchSource: async source => ({
      quotes: source.id === 'p:p1' ? [{ model_id: 'm_disabled', upstream_model_id: 'upstream-disabled', currency: 'CNY', unit: 'per_million_tokens', input: 3, output: 5 }] : [],
      status: 'ok', error: null,
    }) });
    assert.deepEqual(disabledSync.updatedSources, ['p:p1', 'openrouter', 'models_dev', 'litellm', 'vercel', 'alias']);
    assert.equal((await pool.query("SELECT input_price FROM billing_rate_quotes WHERE model_id='m_disabled' AND source='p:p1'")).rows[0].input_price, '3.0000000000', 'prices continue syncing while automatic multiplier updates are disabled');
    assert.equal((await pool.query("SELECT model_multiplier FROM models WHERE id='m_disabled'")).rows[0].model_multiplier, multiplierBeforeDisabledSync, 'disabled price sync does not change model multipliers');
    assert.equal((await pool.query("SELECT COUNT(*)::int AS count FROM billing_rate_multiplier_history WHERE model_id='m_disabled'")).rows[0].count, 0);
    await pool.query(`
      INSERT INTO billing_rate_source_status(source,status,last_checked_at,last_attempt_at,quote_count) VALUES
        ('p:p1','ok',NOW(),NOW(),1),('p:p2','not_configured',NULL,NULL,0),('openrouter','ok',NOW(),NOW(),0),('models_dev','ok',NOW(),NOW(),0)
      ON CONFLICT(source) DO UPDATE SET status=EXCLUDED.status,last_checked_at=EXCLUDED.last_checked_at,last_attempt_at=EXCLUDED.last_attempt_at;
    `);
    const forceRefreshedSources = [];
    const forcedRefresh = await refreshConfiguredPriceSources(pool, { fetchSource: async source => {
      forceRefreshedSources.push(source.id);
      return { quotes: [], status: 'ok', error: null };
    } });
    assert.deepEqual(forceRefreshedSources, ['p:p1'], 'only providers with a configured URL are force-refreshed');
    assert.deepEqual(forcedRefresh.updatedSources, ['p:p1']);
    assert.deepEqual((await pool.query("SELECT jsonb_object_agg(source,status) AS statuses FROM billing_rate_source_status WHERE source IN ('openrouter','models_dev')")).rows[0].statuses, {
      models_dev: 'ok',
      openrouter: 'ok',
    }, 'saving settings does not refresh public reference sources');
    assert.equal((await pool.query("SELECT status FROM billing_rate_source_status WHERE source='p:p2'")).rows[0].status, 'not_configured');
    assert.equal(forcedRefresh.multipliersUpdated, false);
    assert.equal((await pool.query("SELECT model_multiplier FROM models WHERE id='m_disabled'")).rows[0].model_multiplier, multiplierBeforeDisabledSync);
    await pool.query("UPDATE providers SET billing_rates_url=$1 WHERE id='p2'", ['https://prices.example/p2.json']);
    const refreshedWithProvider = [];
    const refreshWithProviderResult = await refreshConfiguredPriceSources(pool, { fetchSource: async source => {
      refreshedWithProvider.push(source.id);
      return { quotes: [], status: 'ok', error: null };
    } });
    assert.deepEqual(refreshedWithProvider, ['p:p1', 'p:p2'], 'newly configured provider URL is refreshed immediately');
    assert.deepEqual(refreshWithProviderResult.updatedSources, ['p:p1', 'p:p2']);
    await pool.query("UPDATE billing_rate_source_status SET status='ok',last_checked_at=NOW() WHERE source='p:p1'");
    await pool.query(`
      DELETE FROM usage_records WHERE model_id='m_disabled';
      DELETE FROM billing_rate_quotes WHERE model_id='m_disabled';
      DELETE FROM models WHERE id='m_disabled';
      INSERT INTO billing_rate_quotes(model_id,source,provider_id,upstream_model_id,currency,unit,input_price,output_price,fetched_at) VALUES
        ('m1','p:p1','p1','upstream-1','CNY','per_million_tokens',2,4,NOW()),
        ('m1','openrouter',NULL,'upstream-1','USD','per_token',0.000003,0.00001,NOW());
      UPDATE billing_rate_quotes SET cached_input_price=1 WHERE model_id='m1' AND source='p:p1';
      UPDATE billing_rate_source_status SET status='ok',last_checked_at=NOW() WHERE source='p:p1';
    `);
    const quoteResult = await pool.query(`
      SELECT COALESCE(brq.quotes,'[]'::jsonb) AS quotes FROM models m
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(jsonb_build_object('source',q.source,'provider_id',q.provider_id,'source_label',p.name,'currency',q.currency,'unit',q.unit,'input_price',q.input_price,'output_price',q.output_price,'exchange_rate',er.cny_per_unit,'exchange_rate_fetched_at',er.fetched_at,'fetched_at',q.fetched_at) ORDER BY q.source) AS quotes
        FROM (SELECT DISTINCT ON(source) source,provider_id,currency,unit,input_price,output_price,fetched_at FROM billing_rate_quotes
          WHERE model_id=m.id AND fetched_at >= NOW()-INTERVAL '14 days' ORDER BY source,fetched_at DESC) q
        LEFT JOIN providers p ON p.id=q.provider_id
        LEFT JOIN LATERAL (SELECT cny_per_unit,fetched_at FROM billing_rate_exchange_rates WHERE currency=q.currency AND fetched_at > NOW()-INTERVAL '48 hours' ORDER BY fetched_at DESC LIMIT 1) er ON TRUE
      ) brq ON TRUE WHERE m.id='m1'
    `);
    assert.deepEqual(quoteResult.rows[0].quotes.map(quote => quote.source), ['openrouter','p:p1']);
    const responseDetails = mergeBillingRateQuotes({ input_price_cny_per_million: 2 }, quoteResult.rows[0].quotes);
    assert.equal(responseDetails.input_price_cny_per_million, 2);
    assert.deepEqual(responseDetails.quotes.map(quote => quote.source), ['openrouter','p:p1']);
    assert.equal(responseDetails.quotes.find(quote => quote.source === 'p:p1').source_label, 'Provider 1');
    assert.equal(responseDetails.quotes.find(quote => quote.source === 'openrouter').exchange_rate, 7);
    assert.ok(responseDetails.quotes.find(quote => quote.source === 'openrouter').exchange_rate_fetched_at);
    const quoteStatusQuery = await pool.query(`
      SELECT jsonb_agg(jsonb_build_object('source',q.source,'source_status',COALESCE(s.status,'unknown'),'source_error',s.error) ORDER BY q.source) AS quotes
      FROM (SELECT DISTINCT ON (source) source FROM billing_rate_quotes WHERE model_id='m1'
        AND fetched_at >= NOW()-INTERVAL '14 days' ORDER BY source,fetched_at DESC) q
      LEFT JOIN billing_rate_source_status s ON s.source=q.source
    `);
    assert.deepEqual(quoteStatusQuery.rows[0].quotes.map(quote => quote.source_status), ['ok','ok']);
    const preview = (await calculateModelTargets(pool, { billing_rates_window_days: 30, billing_rates_max_change_percent: 10 })).find(item => item.model_id === 'm1');
    assert.equal(preview.status, 'ready');
    assert.equal(preview.quotes.length, 2);
    assert.equal(preview.proposed_cache_multiplier, 0.5, 'provider cache price drives the proposed cache multiplier');
    assert.ok(Math.abs(preview.target_multiplier - 4 / 3) < Number.EPSILON * 2);
    assert.equal((await pool.query("SELECT automatic_billing_rates_managed FROM models WHERE id='m1'")).rows[0].automatic_billing_rates_managed, false);
    await pool.query("INSERT INTO billing_rate_source_status(source,status,last_checked_at,last_attempt_at,quote_count) VALUES ('p:p1','error',NOW(),NOW(),1) ON CONFLICT(source) DO UPDATE SET status='error',last_checked_at=NOW(),last_attempt_at=NOW()");
    const failedQuoteStatus = await pool.query(`
      SELECT jsonb_agg(jsonb_build_object('source',q.source,'source_status',COALESCE(s.status,'unknown')) ORDER BY q.source) AS quotes
      FROM (SELECT DISTINCT ON (source) source FROM billing_rate_quotes WHERE model_id='m1'
        AND fetched_at >= NOW()-INTERVAL '14 days' ORDER BY source,fetched_at DESC) q
      LEFT JOIN billing_rate_source_status s ON s.source=q.source
    `);
    assert.equal(failedQuoteStatus.rows[0].quotes.find(quote => quote.source === 'p:p1').source_status, 'error', 'retained quote exposes the current failed source status');
    const failedSourcePreview = (await calculateModelTargets(pool, { billing_rates_window_days: 30, billing_rates_max_change_percent: 10 })).find(item => item.model_id === 'm1');
    assert.equal(failedSourcePreview.source, 'openrouter', 'a failed provider source is skipped in favor of a healthy lower-priority quote');
    const failedSourceTimes = await pool.query("SELECT last_checked_at,last_attempt_at FROM billing_rate_source_status WHERE source='p:p1'");
    const failedAttemptAt = failedSourceTimes.rows[0].last_attempt_at;
    await saveQuotes(pool, { id: 'p:p1', provider_id: 'p1' }, { quotes: [], status: 'error', error: 'retry test' });
    const retriedSourceTimes = await pool.query("SELECT last_checked_at,last_attempt_at FROM billing_rate_source_status WHERE source='p:p1'");
    assert.equal(retriedSourceTimes.rows[0].last_checked_at.getTime(), failedSourceTimes.rows[0].last_checked_at.getTime(), 'failed attempt preserves last successful check time');
    assert.ok(retriedSourceTimes.rows[0].last_attempt_at.getTime() >= failedAttemptAt.getTime(), 'failed attempt refreshes retry backoff time');
    assert.equal(require('../utils/automatic-billing-rates').shouldRetryPriceSource('error', retriedSourceTimes.rows[0].last_attempt_at, Date.now()), false);
    await pool.query("UPDATE billing_rate_source_status SET status='ok' WHERE source='p:p1'");
    const previewSettings = await readSettings(pool);
    const previewFingerprint = await getPreviewInputFingerprint(pool, previewSettings);
    const stalePricePreview = {
      generated_at: 'stale-price-preview',
      input_fingerprint: previewFingerprint,
      models: [{ model_id: 'm1', status: 'ready', current_multiplier: 1, proposed_multiplier: 1.2, target_multiplier: 1.2, source: 'p:p1' }],
    };
    await pool.query("INSERT INTO settings(key,value) VALUES ('billing_rates_pending_preview',$1::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [JSON.stringify(stalePricePreview)]);
    await pool.query("UPDATE billing_rate_quotes SET input_price=3 WHERE model_id='m1' AND source='p:p1'");
    await assert.rejects(applyPreview(pool, stalePricePreview, true), /价格、汇率或倍率计算设置已在预览后变化/);
    assert.equal((await pool.query("SELECT model_multiplier FROM models WHERE id='m1'")).rows[0].model_multiplier, '1.000000', 'stale human preview cannot change the model multiplier');
    await pool.query("UPDATE billing_rate_quotes SET input_price=2 WHERE model_id='m1' AND source='p:p1'");
    const modelStateFingerprint = await getPreviewInputFingerprint(pool, previewSettings);
    await pool.query("UPDATE models SET enabled=FALSE WHERE id='m1'");
    await assert.notEqual(await getPreviewInputFingerprint(pool, previewSettings), modelStateFingerprint, 'model eligibility changes invalidate a preview fingerprint');
    await pool.query("UPDATE models SET enabled=TRUE WHERE id='m1'");
    await pool.query("UPDATE billing_rate_quotes SET input_price=2 WHERE model_id='m1' AND source='p:p1'; UPDATE settings SET value='null'::jsonb WHERE key='billing_rates_pending_preview'");

    await pool.query(`
      INSERT INTO billing_rate_source_status(source,status,last_checked_at,last_attempt_at,quote_count) VALUES
        ('p:p1','ok',NOW(),NOW(),1),('p:p2','ok',NOW(),NOW(),1),
        ('openrouter','ok',NOW(),NOW(),1),('models_dev','ok',NOW(),NOW(),0)
      ON CONFLICT(source) DO UPDATE SET status=EXCLUDED.status,error=NULL,last_checked_at=EXCLUDED.last_checked_at,quote_count=EXCLUDED.quote_count;
      UPDATE billing_rate_source_status SET last_attempt_at=NOW()-INTERVAL '7 hours' WHERE source='p:p2';
      INSERT INTO billing_rate_quotes(model_id,source,provider_id,upstream_model_id,currency,unit,input_price,output_price,fetched_at)
        VALUES ('m1','p:p1','p1','upstream-1','CNY','per_million_tokens',2,4,NOW());
      UPDATE billing_rate_quotes SET cached_input_price=1 WHERE model_id='m1' AND source='p:p1';
      INSERT INTO models(id,name,upstream_model_id,provider,model_multiplier,image_ratio,automatic_billing_rates_enabled,automatic_billing_rates_managed) VALUES ('m0','Zero model','upstream-0','p1',0,2,TRUE,TRUE);
      INSERT INTO models(id,name,upstream_model_id,provider,model_multiplier) VALUES ('m_missing','Missing quote model','upstream-missing','p1',1);
      INSERT INTO billing_rate_quotes(model_id,source,provider_id,upstream_model_id,currency,unit,input_price,output_price,fetched_at) VALUES ('m0','p:p1','p1','upstream-0','CNY','per_million_tokens',1,3,NOW());
      INSERT INTO usage_records(model_id,prompt_tokens,completion_tokens,cached_tokens,image_tokens,weighted_tokens,request_type) VALUES ('m0',1000000,0,0,0,1000000,'chat');
      INSERT INTO settings(key,value) VALUES
        ('billing_rates_interval_days','7'::jsonb),
        ('billing_rates_max_change_percent','10'::jsonb),
        ('billing_rates_window_days','30'::jsonb),
        ('billing_rates_last_run_at',to_jsonb((NOW()-INTERVAL '8 days')::text))
      ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value;
      UPDATE settings SET value='true'::jsonb WHERE key='billing_rates_enabled';
    `);
    const fetchedSources = [];
    const isolatedDb = {
      async query(sql, params) {
        return pool.query(sql, params);
      },
      async connect() {
        const client = await pool.connect();
        return {
          async query(sql, params) {
            if (sql.includes('pg_try_advisory_lock') || sql.includes('pg_advisory_unlock')) return { rows: [{ locked: true }], rowCount: 1 };
            return client.query(sql, params);
          },
          release() { client.release(); },
        };
      },
    };
    const zeroCandidate = (await calculateModelTargets(isolatedDb, { billing_rates_window_days: 30, billing_rates_max_change_percent: 10 })).find(item => item.model_id === 'm0');
    assert.equal(zeroCandidate.zero_multiplier_requires_confirmation, true, JSON.stringify(zeroCandidate));
    const zeroStatus = await pool.query(`
      SELECT (m.automatic_billing_rates_managed AND COALESCE(m.model_multiplier, 1) = 0) AS billing_rate_zero_preserved
      FROM models m WHERE m.id='m0'
    `);
    assert.equal(zeroStatus.rows[0].billing_rate_zero_preserved, true);
    const fetchSource = async source => {
      fetchedSources.push(source.id);
      if (source.id === 'p:p2') return {
        quotes: [{ model_id: 'm0', upstream_model_id: 'upstream-0', currency: 'CNY', unit: 'per_million_tokens', input: 2, output: 4, cached_input: null, image_input: null }],
        status: 'ok', error: null,
      };
      if (source.id === 'p:p1') return { quotes: [], status: 'error', error: 'test source unavailable' };
      return { quotes: [], status: 'ok', error: null };
    };
    const scheduled = await runScheduledUpdate(isolatedDb, { fetchSource });
    assert.deepEqual(scheduled, { updated: 1 });
    assert.deepEqual(fetchedSources, ['p:p2']);
    const providerStatus = await pool.query("SELECT status,error,quote_count FROM billing_rate_source_status WHERE source='p:p2'");
    assert.equal(providerStatus.rows[0].status, 'ok');
    assert.equal(providerStatus.rows[0].error, null);
    assert.equal(providerStatus.rows[0].quote_count, 1);
    const providerQuotes = await pool.query("SELECT model_id FROM billing_rate_quotes WHERE source='p:p2' ORDER BY model_id");
    assert.deepEqual(providerQuotes.rows.map(row => row.model_id), ['m0'], 'a successful partial response replaces the previous source snapshot');
    await saveQuotes(pool, { id: 'p:p2', provider_id: 'p2' }, {
      quotes: [{ model_id: 'm1', upstream_model_id: 'upstream-1', currency: 'CNY', unit: 'per_million_tokens', input: 2, output: 4, cached_input: null, image_input: null }],
      status: 'ok', error: null,
    });
    const refreshedProviderQuotes = await pool.query("SELECT model_id FROM billing_rate_quotes WHERE source='p:p2' ORDER BY model_id");
    assert.deepEqual(refreshedProviderQuotes.rows.map(row => row.model_id), ['m1'], 'models absent from a newer successful snapshot cannot keep stale quotes');
    assert.equal((await pool.query("SELECT status FROM billing_rate_source_status WHERE source='p:p1'")).rows[0].status, 'ok');
    const zeroManaged = await pool.query("UPDATE models SET automatic_billing_rates_managed=TRUE WHERE id='m0'");
    assert.equal(zeroManaged.rowCount, 1);
    await pool.query("UPDATE settings SET value=to_jsonb((NOW()-INTERVAL '8 days')::text) WHERE key='billing_rates_last_run_at'");
    const secondRun = await runScheduledUpdate(isolatedDb, { fetchSource: async source => { throw new Error(`Unexpected refresh for ${source.id}`); } });
    assert.deepEqual(secondRun, { updated: 1 });
    assert.equal((await pool.query("SELECT model_multiplier FROM models WHERE id='m0'")).rows[0].model_multiplier, '0.000000');
    const preservedZeroStatus = await pool.query(`
      SELECT (m.automatic_billing_rates_managed AND COALESCE(m.model_multiplier, 1) = 0) AS billing_rate_zero_preserved
      FROM models m WHERE m.id='m0'
    `);
    assert.equal(preservedZeroStatus.rows[0].billing_rate_zero_preserved, true);
    for (const source of [modelLibrarySource, modelDetailsSource]) {
      assert.match(source, /m.image_ratio/);
      assert.match(source, /image_ratio: row.image_ratio/);
      assert.match(source, /billing_rate_zero_preserved: row.billing_rate_zero_preserved/);
    }
    const multiplierTooltip = require('node:fs').readFileSync(require('node:path').join(__dirname, '../../public/js/app/model-library-04-render-2.js'), 'utf8');
    const tooltipPricing = multiplierTooltip.slice(multiplierTooltip.indexOf('const inputImageRatio'));
    assert.match(tooltipPricing, /row\('普通输入', price\.format\(rate\)\)/);
    assert.match(tooltipPricing, /row\('输出', price\.format\(rate\)\)/);
    assert.match(tooltipPricing, /row\('缓存读取', price\.format\(rate \* cacheMultiplier\)\)/);
    assert.match(tooltipPricing, /row\('图片输入', price\.format\(rate \* inputImageRatio\)\)/);
    assert.equal((await pool.query("SELECT model_multiplier FROM models WHERE id='m1'")).rows[0].model_multiplier, '1.333333');
    const m1AfterPreview = (await pool.query("SELECT cache_multiplier FROM models WHERE id='m1'")).rows[0];
    assert.equal(Number(m1AfterPreview.cache_multiplier), 0.5, 'applying the preview writes cache_multiplier');
    let pendingPreview = (await readSettings(isolatedDb)).billing_rates_pending_preview;
    assert.equal(pendingPreview.zero_multiplier_preserved, true);
    assert.deepEqual(pendingPreview.models.map(item => item.model_id), ['m0', 'm_missing']);
    assert.equal(pendingPreview.models.find(item => item.model_id === 'm_missing').status, 'missing_price');
    assert.equal(pendingPreview.skipped_model_count, 1);
    assert.equal((await pool.query("SELECT image_ratio FROM models WHERE id='m0'")).rows[0].image_ratio, '2.0000');
    assert.equal((await pool.query("SELECT model_multiplier FROM models WHERE id='m1'")).rows[0].model_multiplier, '1.333333');
    assert.equal((await pool.query("SELECT value FROM settings WHERE key='billing_rates_last_run_at'")).rows.length, 1);

    await pool.query(`
      INSERT INTO models(id,name,upstream_model_id,provider,model_multiplier,automatic_billing_rates_enabled,automatic_billing_rates_managed)
        VALUES ('m_gradual','Gradual model','upstream-gradual','p1',2,TRUE,TRUE);
      INSERT INTO usage_records(model_id,prompt_tokens,completion_tokens,cached_tokens,image_tokens,weighted_tokens,request_type)
        VALUES ('m_gradual',1000000,0,0,0,200000,'chat');
      INSERT INTO billing_rate_source_status(source,status,last_checked_at,last_attempt_at,quote_count)
        VALUES ('p:p1','ok',NOW(),NOW(),1) ON CONFLICT(source) DO UPDATE
        SET status='ok',last_checked_at=NOW(),last_attempt_at=NOW(),quote_count=1;
      INSERT INTO billing_rate_quotes(model_id,source,provider_id,upstream_model_id,currency,unit,input_price,output_price,fetched_at)
        VALUES ('m_gradual','p:p1','p1','upstream-gradual','CNY','per_million_tokens',2,2,NOW());
      UPDATE settings SET value=to_jsonb((NOW()-INTERVAL '8 days')::text) WHERE key='billing_rates_last_run_at';
      UPDATE models SET enabled=FALSE WHERE id NOT IN ('m_gradual');
    `);
    const stableQuoteFetch = async source => source.id === 'p:p1'
      ? { quotes: [{ model_id: 'm_gradual', upstream_model_id: 'upstream-gradual', currency: 'CNY', unit: 'per_million_tokens', input: 2, output: 2, cached_input: null, image_input: null }], status: 'ok', error: null }
      : { quotes: [], status: 'ok', error: null };
    assert.deepEqual(await runScheduledUpdate(isolatedDb, { fetchSource: stableQuoteFetch }), { updated: 1 });
    assert.equal((await pool.query("SELECT model_multiplier FROM models WHERE id='m_gradual'")).rows[0].model_multiplier, '2.200000',
      'the first scheduled cycle moves a managed multiplier by at most 10% toward a target of 10');
    assert.deepEqual(await runScheduledUpdate(isolatedDb, { fetchSource: stableQuoteFetch }), { skipped: 'not_due' },
      'a repeated scheduler tick inside the configured period cannot adjust the multiplier again');
    await pool.query("UPDATE settings SET value=to_jsonb((NOW()-INTERVAL '8 days')::text) WHERE key='billing_rates_last_run_at'");
    assert.deepEqual(await runScheduledUpdate(isolatedDb, { fetchSource: stableQuoteFetch }), { updated: 1 });
    assert.equal((await pool.query("SELECT model_multiplier FROM models WHERE id='m_gradual'")).rows[0].model_multiplier, '2.420000',
      'the second due cycle applies another maximum 10% step toward the unchanged target');
    assert.deepEqual((await pool.query("SELECT old_multiplier::text,new_multiplier::text FROM billing_rate_multiplier_history WHERE model_id='m_gradual' ORDER BY created_at,id")).rows,
      [{ old_multiplier: '2.000000', new_multiplier: '2.200000' }, { old_multiplier: '2.200000', new_multiplier: '2.420000' }]);

    await pool.query(`
      UPDATE settings SET value='false'::jsonb WHERE key='billing_rates_enabled';
      UPDATE models SET automatic_billing_rates_enabled=FALSE WHERE id='m_gradual';
      UPDATE billing_rate_source_status SET status='ok',last_checked_at=NOW(),last_attempt_at=NOW()
        WHERE source IN ('p:p1','openrouter','models_dev');
    `);
    assert.equal((await pool.query("SELECT automatic_billing_rates_managed FROM models WHERE id='m_gradual'")).rows[0].automatic_billing_rates_managed, true,
      'disabling automatic rates keeps the historical managed marker for future gradual changes');
    const reopenedPreview = await buildPreview(isolatedDb);
    const reopenedModel = reopenedPreview.models.find(item => item.model_id === 'm_gradual');
    assert.equal(reopenedModel.status, 'ready');
    assert.ok(Math.abs(reopenedModel.proposed_multiplier - 2.662) < 1e-9,
      'manual preview after disabling automatic rates keeps the 10 percent gradual limit');
    await applyPreview(isolatedDb, reopenedPreview, true);
    assert.equal((await pool.query("SELECT model_multiplier FROM models WHERE id='m_gradual'")).rows[0].model_multiplier, '2.662000',
      'applying a manual preview while automatic rates are disabled updates the multiplier');
    assert.equal((await pool.query("SELECT value FROM settings WHERE key='billing_rates_enabled'")).rows[0].value, true,
      'applying a manual preview re-enables automatic rates');
    assert.equal((await pool.query("SELECT automatic_billing_rates_enabled FROM models WHERE id='m_gradual'")).rows[0].automatic_billing_rates_enabled, true);

    await pool.query(`
      UPDATE settings SET value='false'::jsonb WHERE key='billing_rates_enabled';
      UPDATE models SET automatic_billing_rates_enabled=FALSE WHERE id='m_gradual';
    `);
    const staleManualPreview = await buildPreview(isolatedDb);
    await pool.query("UPDATE models SET model_multiplier=2.7 WHERE id='m_gradual'");
    await assert.rejects(applyPreview(isolatedDb, staleManualPreview, true), /已在预览后/,
      'a manual preview still becomes stale when the model multiplier changes after preview generation');

    await pool.query("UPDATE providers SET billing_rates_url='' WHERE id='p1'");
    await pool.query('UPDATE billing_rate_quotes SET input_price=999 WHERE model_id=\'m_gradual\' AND source=\'p:p1\'');
    await pool.query("UPDATE billing_rate_source_status SET status='ok',last_checked_at=NOW(),last_attempt_at=NOW() WHERE source='p:p1'");
    await syncPriceQuotes(isolatedDb, { fetchSource: async source => {
      if (source.provider_id) throw new Error('cleared providers must not be fetched');
      return { quotes: [], status: 'ok', error: null };
    } });
    assert.equal((await pool.query("SELECT COUNT(*)::int AS count FROM billing_rate_quotes WHERE source='p:p1'")).rows[0].count, 0,
      'clearing a provider catalog removes its stale quotes');
    const clearedPreview = (await calculateModelTargets(isolatedDb, { billing_rates_window_days: 30, billing_rates_max_change_percent: 10 })).find(item => item.model_id === 'm_gradual');
    assert.notEqual(clearedPreview.source, 'p:p1', 'a cleared provider source cannot drive a multiplier');
    // LiteLLM 与 Vercel AI Gateway 兜底报价源的格式转换、型号匹配与优先级。
    const { normalizeLitellmPayload, normalizeVercelGatewayPayload, quoteRowsFromPayload, selectQuote } = require('../utils/automatic-billing-rates');
    const litellmEntries = normalizeLitellmPayload({
      sample_spec: { input_cost_per_token: 'not-a-number' },
      'azure/gpt-image-2.6-flare': { input_cost_per_token: 0.000009, output_cost_per_image_token: 0.00005 },
      'gpt-image-2.6-flare': { input_cost_per_token: 0.000005, output_cost_per_image_token: 0.00003, cache_read_input_token_cost: 0.00000125 },
      'opencode_go/kimi-k3.2-flash': { input_cost_per_token: 0.0000003, output_cost_per_token: 0.0000012, cache_read_input_token_cost: 0.000000006 },
    });
    const fallbackModels = [
      { id: 'fallback-flare', upstream_model_id: 'gpt-image-2.6-flare' },
      { id: 'fallback-kimi', upstream_model_id: 'kimi-k3.2-flash' },
    ];
    const litellmRows = quoteRowsFromPayload('litellm', litellmEntries, fallbackModels);
    assert.equal(litellmRows.length, 2);
    const litellmFlare = litellmRows.find(row => row.model_id === 'fallback-flare');
    assert.equal(litellmFlare.input, 5);
    assert.equal(litellmFlare.output, 30, 'bare LiteLLM image quote beats prefixed azure duplicate via unprefixed-first order');
    assert.equal(litellmFlare.cached_input, 1.25);
    const litellmKimi = litellmRows.find(row => row.model_id === 'fallback-kimi');
    assert.equal(litellmKimi.input, 0.3);
    assert.equal(litellmKimi.output, 1.2);
    assert.ok(Math.abs(litellmKimi.cached_input - 0.006) < 1e-12);
    const vercelRows = quoteRowsFromPayload('vercel', normalizeVercelGatewayPayload({ data: [
      { id: 'openai/gpt-image-2.6-flare', pricing: { input: '0.000005', output: '0.00003', input_cache_read: '0.00000125' } },
      { id: 'vendor/no-price', pricing: {} },
    ] }), fallbackModels);
    assert.equal(vercelRows.length, 1);
    assert.equal(vercelRows[0].input, 5);
    assert.equal(vercelRows[0].output, 30);
    assert.equal(vercelRows[0].cached_input, 1.25);
    const prioNow = new Date().toISOString();
    const mkQuote = (source, price) => ({ source, provider_id: null, currency: 'USD', unit: 'per_million_tokens', input_price: price, output_price: price, cached_input_price: null, image_input_price: null, fetched_at: prioNow });
    const fx = new Map([['USD', { rate: 7 }]]);
    assert.equal(selectQuote([mkQuote('vercel', 1), mkQuote('litellm', 2), mkQuote('models_dev', 3), mkQuote('openrouter', 4)], fx, new Map()).quote.input_price, 4, 'openrouter preferred over fallback sources');
    assert.equal(selectQuote([mkQuote('vercel', 1), mkQuote('litellm', 2), mkQuote('models_dev', 3)], fx, new Map()).quote.input_price, 3, 'models_dev preferred before litellm/vercel');
    assert.equal(selectQuote([mkQuote('vercel', 1), mkQuote('litellm', 2)], fx, new Map()).quote.input_price, 2, 'litellm preferred before vercel');
    assert.equal(selectQuote([mkQuote('vercel', 1)], fx, new Map()).quote.input_price, 1, 'vercel used as last-resort quote');

    // 新模型增量自动倍率：只处理指定的新模型，不影响存量倍率、全局周期或待审预览。
    const { runNewModelsAutomaticBillingRates } = require('../utils/automatic-billing-rates');
    await pool.query(`
      UPDATE settings SET value='true'::jsonb WHERE key='billing_rates_enabled';
      INSERT INTO settings(key,value) VALUES
        ('billing_rates_last_run_at','"2026-12-01T00:00:00.000Z"'::jsonb),
        ('billing_rates_pending_preview','{"generated_at":"keep-me","models":[]}'::jsonb)
      ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value;
      INSERT INTO providers(id,name,billing_rates_url) VALUES ('p_nm','New Model Provider','https://prices.example/p_nm.json'),('p_other','Other Provider','https://prices.example/other.json');
      INSERT INTO models(id,name,upstream_model_id,provider,enabled,model_multiplier,automatic_billing_rates_enabled,automatic_billing_rates_managed) VALUES
        ('nm_ratio','New Ratio','up-nm-ratio','p_nm',TRUE,1,FALSE,FALSE),
        ('nm_free','New Free','up-nm-free','p_nm',TRUE,1,FALSE,FALSE),
        ('nm_fixed','New Fixed','up-nm-fixed','p_nm',TRUE,1,FALSE,FALSE),
        ('nm_missing','New Missing','up-nm-missing','p_nm',TRUE,1,FALSE,FALSE),
        ('nm_disabled_model','New Disabled','up-nm-disabled','p_nm',FALSE,1,FALSE,FALSE),
        ('nm_already_managed','Already Managed','up-nm-managed','p_nm',TRUE,4,TRUE,TRUE),
        ('existing_manual','Existing Manual','up-existing-manual','p_nm',TRUE,1,FALSE,FALSE);
    `);
    const newModelFetchCalls = [];
    const newModelDeps = { fetchSource: async source => {
      newModelFetchCalls.push(source.id);
      if (source.id === 'p:p_nm') return { status: 'ok', error: null, quotes: [
        { model_id: 'nm_ratio', upstream_model_id: 'up-nm-ratio', currency: 'CNY', unit: 'per_million_tokens', input: 2, output: 4, cached_input: null, image_input: null },
        { model_id: 'nm_free', upstream_model_id: 'up-nm-free', currency: 'CNY', unit: 'per_million_tokens', input: 0, output: 0, cached_input: null, image_input: null },
        { model_id: 'nm_fixed', upstream_model_id: 'up-nm-fixed', currency: 'CNY', unit: 'per_call', pricing_mode: 'fixed', fixed_unit: 'call', fixed_price: 1.5, input: 0, output: 0, cached_input: null, image_input: null },
      ] };
      return { status: 'ok', error: null, quotes: [] };
    } };
    const newModelIds = ['nm_ratio', 'nm_free', 'nm_fixed', 'nm_missing', 'nm_disabled_model', 'nm_already_managed'];
    const newRun = await runNewModelsAutomaticBillingRates(pool, newModelIds, newModelDeps);
    assert.equal(newRun.updated, 3, 'only the three ready enabled new models are updated');
    assert.deepEqual([...new Set(newModelFetchCalls)].sort(), ['litellm', 'models_dev', 'openrouter', 'p:p_nm', 'vercel'], 'refreshes public sources and only the new models provider catalog');
    const newState = async id => (await pool.query('SELECT model_multiplier,billing_mode,model_price,fixed_billing_unit,automatic_billing_rates_enabled,automatic_billing_rates_managed FROM models WHERE id=$1', [id])).rows[0];
    const ratioState = await newState('nm_ratio');
    assert.equal(Number(ratioState.model_multiplier), 2.2, '无缓存报价按 0.5 输入 + 0.4 缓存(回退输入价) + 0.1 输出配比估算');
    assert.equal(ratioState.automatic_billing_rates_enabled, true);
    assert.equal(ratioState.automatic_billing_rates_managed, true);
    const freeState = await newState('nm_free');
    assert.equal(Number(freeState.model_multiplier), 0);
    assert.equal(freeState.automatic_billing_rates_enabled, true);
    const fixedState = await newState('nm_fixed');
    assert.equal(fixedState.billing_mode, 'fixed');
    assert.equal(Number(fixedState.model_price), 1.5);
    assert.equal(fixedState.fixed_billing_unit, 'call');
    assert.equal(fixedState.automatic_billing_rates_enabled, true);
    assert.equal(Number(fixedState.model_multiplier), 1, 'fixed pricing keeps model_multiplier untouched');
    for (const untouched of ['nm_missing', 'nm_disabled_model', 'nm_already_managed', 'existing_manual']) {
      const state = await newState(untouched);
      assert.equal(state.automatic_billing_rates_managed, untouched === 'nm_already_managed', `${untouched} must not gain new auto management`);
    }
    assert.equal(Number((await newState('nm_already_managed')).model_multiplier), 4, 'already managed model is not re-initialized');
    assert.equal(Number((await newState('existing_manual')).model_multiplier), 1, 'existing unmanaged model outside batch is untouched');
    assert.equal((await pool.query("SELECT COUNT(*)::int AS count FROM billing_rate_multiplier_history WHERE model_id='nm_ratio' AND details->>'trigger'='new_model'")).rows[0].count, 1, 'new model adjustment writes history marker');
    assert.equal((await pool.query("SELECT value FROM settings WHERE key='billing_rates_last_run_at'")).rows[0].value, '2026-12-01T00:00:00.000Z', 'global 7-day schedule timestamp is unchanged');
    assert.equal((await pool.query("SELECT value FROM settings WHERE key='billing_rates_pending_preview'")).rows[0].value.generated_at, 'keep-me', 'pending manual preview is not overwritten');

    await pool.query("UPDATE settings SET value='false'::jsonb WHERE key='billing_rates_enabled'");
    const disabledNewRun = await runNewModelsAutomaticBillingRates(pool, ['nm_missing'], newModelDeps);
    assert.equal(disabledNewRun.skipped, 'disabled', 'respects global automatic rates switch');
    assert.equal((await newState('nm_missing')).automatic_billing_rates_enabled, false);

    console.log('AUTOMATIC_BILLING_RATES_POSTGRES_OK');
  } finally {
    await pool.end();
    cluster.stop();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
