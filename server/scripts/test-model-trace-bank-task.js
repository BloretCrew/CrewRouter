'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const express = require('express');
const { Client, Pool } = require('pg');
const { createIsolatedPostgresFixture } = require('./test-support/isolated-postgres');
const { ensureModelTraceTables } = require('../utils/model-trace-migration');
const { createStore, keyId } = require('../utils/model-trace-store');
const { createRunner } = require('../utils/model-trace-runner');
const { createRouter } = require('../routes/model-trace');
const {
  loadCore,
  loadBank,
  loadActiveBank,
  loadBankData,
  loadAsset,
  loadBundledMetadata,
  getActiveVersion,
  sha256,
} = require('../utils/model-trace-core');
const { activateVersionRow } = require('../utils/model-trace-bank-sync');

const outputsText = Array.from({ length: 300 }, (_, index) => index % 2 ? 230 + (index * 17 + 31) % 125 : 1 + (index * 13 + 23) % 120).join(' ');

async function main() {
  const context = { after() {} };
  const cluster = createIsolatedPostgresFixture(context, 'model-trace-task');
  const connection = cluster.connection;
  const admin = new Client(connection);
  await admin.connect();
  await cluster.assertIsolation(admin);
  const schemaName = `model_trace_task_${randomUUID().replace(/-/g, '')}`;
  await admin.query(`CREATE SCHEMA ${schemaName}`);
  const pool = cluster.track(new Pool({ ...connection, options: `-c search_path=${schemaName}` }));
  let router;
  let server;
  try {
    await pool.query(`CREATE TABLE users (id INTEGER PRIMARY KEY, balance NUMERIC(18,6), is_admin BOOLEAN DEFAULT FALSE);
      CREATE TABLE teams (id INTEGER PRIMARY KEY, quota_rules JSONB);
      CREATE TABLE user_teams (user_id INTEGER, team_id INTEGER);
      CREATE TABLE providers (id TEXT PRIMARY KEY, name TEXT, base_url TEXT, format TEXT, api_key TEXT, api_keys JSONB, key_mode TEXT,
        proxy_pool JSONB, proxy_subscription_url TEXT, proxy_enabled BOOLEAN, proxy_mode TEXT, proxy_url TEXT, proxy_use_system BOOLEAN,
        test_user_agent TEXT, created_by INTEGER, enabled BOOLEAN);
      CREATE TABLE models (id TEXT PRIMARY KEY, name TEXT, upstream_model_id TEXT, alias TEXT, series TEXT, model_series TEXT, icon_url TEXT,
        model_multiplier NUMERIC, cache_multiplier NUMERIC DEFAULT 1, provider TEXT, enabled BOOLEAN);
      CREATE TABLE team_models (team_id INTEGER, model_id TEXT, enabled BOOLEAN);
      CREATE TABLE series (name TEXT PRIMARY KEY, icon_url TEXT);
      CREATE TABLE settings (key TEXT PRIMARY KEY, value JSONB NOT NULL, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE usage_records (id SERIAL PRIMARY KEY, user_id INTEGER, model_id TEXT, provider_id TEXT, request_type TEXT,
        request_source TEXT, tokens_used INTEGER, prompt_tokens INTEGER, completion_tokens INTEGER, cached_tokens INTEGER,
        image_tokens BIGINT, weighted_tokens BIGINT, equivalent_requests NUMERIC(18,8), cost NUMERIC(10,6), history_hidden BOOLEAN,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE quota_data (user_id INTEGER, model_name TEXT, created_at TIMESTAMP, token_used INTEGER, weighted_tokens BIGINT,
        count INTEGER, quota NUMERIC, UNIQUE(user_id, model_name, created_at));
      INSERT INTO users VALUES (1, 1, FALSE);
      INSERT INTO teams VALUES (1, '[]');
      INSERT INTO user_teams VALUES (1, 1);
      INSERT INTO providers (id, name, base_url, format, api_key, key_mode, enabled)
        VALUES ('p', 'Provider', 'https://example.com', 'openai', 'top-secret', 'fixed', TRUE);
      INSERT INTO models (id, name, upstream_model_id, model_multiplier, provider, enabled)
        VALUES ('m', 'Model', 'fixed-model', 1, 'p', TRUE);
      INSERT INTO team_models VALUES (1, 'm', TRUE);`);
    await ensureModelTraceTables(pool);

    const vendor = path.resolve(__dirname, '../../public/vendor/modeltrace');
    const bankText = fs.readFileSync(path.join(vendor, 'data/unified_bank.json'), 'utf8');
    const bank = JSON.parse(bankText);
    const detector = fs.readFileSync(path.join(vendor, 'data/shared_detector.bin'));
    const metadata = await loadBundledMetadata();
    for (const [version, active] of [['fixture-bank-v1', true], ['fixture-bank-v2', false]]) {
      await pool.query(`INSERT INTO model_trace_banks
        (version, built_at, source, source_meta, bank_hash, detector_hash, algorithm_version, candidate_count, manifest, bank, bank_text, detector, status, is_active)
        VALUES ($1, $2, 'bundled-fixture', '{}'::jsonb, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10, $11, $12)`,
      [version, bank.built_at, metadata.bank_hash, metadata.detector_hash, metadata.algorithm_version,
        bank.models.length, JSON.stringify(metadata), JSON.stringify(bank), bankText, detector, active ? 'active' : 'ready', active]);
    }
    assert.equal(await getActiveVersion(pool), 'fixture-bank-v1');
    const loadedV1 = await loadBank('fixture-bank-v1', pool);
    assert.equal(loadedV1.version, 'fixture-bank-v1');
    assert.equal(loadedV1.bank.models.length, 83);
    const dataV1 = await loadBankData('fixture-bank-v1', pool);
    assert.equal(sha256(Buffer.from(dataV1.bankText, 'utf8')), metadata.bank_hash);
    assert.equal(sha256(dataV1.detectorBytes), metadata.detector_hash);

    const keys = model => [{ key: model.api_key, enabled: true }];
    const store = createStore({ pool, getKeys: keys });
    const snapshotV1 = { ...metadata, asset_version: 'fixture-bank-v1' };
    const body = () => ({ model_id: 'm', key_id: keyId('top-secret'), idempotency_key: randomUUID() });
    const job = await store.create(1, body(), snapshotV1);
    assert.equal(job.version.asset_version, 'fixture-bank-v1');

    // 切换活动版本后，运行中的任务仍按创建时固定版本加载与计算。
    await activateVersionRow(pool, 'fixture-bank-v2');
    assert.equal(await getActiveVersion(pool), 'fixture-bank-v2');
    const loadedVersions = [];
    const runner = createRunner({
      store,
      loadCore,
      loadBankData: async version => {
        const data = await loadBankData(version, pool);
        loadedVersions.push(data.version);
        return data;
      },
      transport: async options => {
        assert.ok(await options.beforeSend());
        return { text: outputsText, usage: { promptTokens: 100, completionTokens: 200, cachedTokens: 0 }, response_model: 'fixed-model' };
      },
    });
    try {
      runner.enqueue(job.id);
      while (!runner.idle()) await new Promise(resolve => setTimeout(resolve, 10));
    } finally { await runner.stop(); }
    const finished = await store.get(1, job.id);
    assert.equal(finished.status, 'completed', finished.error);
    assert.equal(finished.result.results.length, 83);
    assert.equal(finished.result.method, 'shared-detector-v2');
    assert.ok(loadedVersions.length > 0);
    assert.ok(loadedVersions.every(version => version === 'fixture-bank-v1'), 'runner must load the job pinned version');

    // 版本化资源接口与任务创建记录活动版本。
    router = createRouter({
      pool,
      getKeys: keys,
      loadCore,
      loadBank,
      loadActiveBank: () => loadActiveBank(pool),
      loadBankData: version => loadBankData(version, pool),
      loadAsset: (version, file) => loadAsset(version, file, pool),
      transport: async options => { assert.ok(await options.beforeSend()); return { text: outputsText, usage: { promptTokens: 100, completionTokens: 200 } }; },
    });
    await router.initialize();
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.session = { user: { id: 1 }, csrfToken: 'test-csrf' }; next(); });
    app.use('/api/user/model-trace', router);
    server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const root = `http://127.0.0.1:${server.address().port}/api/user/model-trace`;
    const bankResponse = await fetch(`${root}/bank`);
    assert.equal(bankResponse.status, 200);
    const bankView = await bankResponse.json();
    assert.equal(bankView.asset_version, 'fixture-bank-v2');
    assert.equal(bankView.asset_base_url, '/api/user/model-trace/assets/fixture-bank-v2');
    assert.equal(bankView.candidate_count, 83);
    assert.equal(bankView.bank_version, metadata.bank_hash);

    const assetBase = `${root.replace('/api/user/model-trace', '')}${bankView.asset_base_url}`;
    const assetMetaResponse = await fetch(`${assetBase}/metadata.json`);
    assert.equal(assetMetaResponse.status, 200);
    assert.match(assetMetaResponse.headers.get('cache-control') || '', /immutable/);
    assert.equal((await assetMetaResponse.json()).bank_hash, metadata.bank_hash);
    const bankAsset = await fetch(`${assetBase}/data/unified_bank.json`);
    assert.equal(bankAsset.status, 200);
    assert.equal(sha256(Buffer.from(await bankAsset.arrayBuffer())), metadata.bank_hash);
    const detectorAsset = await fetch(`${assetBase}/data/shared_detector.bin`);
    assert.equal(detectorAsset.status, 200);
    assert.equal(sha256(Buffer.from(await detectorAsset.arrayBuffer())), metadata.detector_hash);
    assert.equal((await fetch(`${root}/assets/missing-version/metadata.json`)).status, 404);
    assert.equal((await fetch(`${root}/assets/fixture-bank-v2/not-allowed.txt`)).status, 404);

    const createResponse = await fetch(`${root}/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'test-csrf' },
      body: JSON.stringify(body()),
    });
    assert.equal(createResponse.status, 202);
    const created = await createResponse.json();
    assert.equal(created.job.version.asset_version, 'fixture-bank-v2');
    assert.equal(created.job.target.model_id, 'm');
    while (!router.runner.idle()) await new Promise(resolve => setTimeout(resolve, 10));
    const createdFinished = await router.store.get(1, created.job.id);
    assert.equal(createdFinished.status, 'completed', createdFinished.error);
    assert.equal(createdFinished.result.results.length, 83);

    console.log('PASS model-trace-bank-task: active version resolution, pinned job version survives active switch, worker scores with pinned bank data, versioned asset route bytes/cache/404, /bank active version, job creation snapshot and full job completion');
  } finally {
    if (router) await router.shutdown();
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    await pool.end().catch(() => {});
    await admin.end().catch(() => {});
    cluster.stop();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
