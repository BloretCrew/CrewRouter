'use strict';

// 用独立 PostgreSQL 验证请求名映射的事务、时间字段和旧结构的迁移。
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const express = require('express');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');

async function seedSchema(db, legacy = false) {
  await db.query(`CREATE TABLE users (
    id SERIAL PRIMARY KEY, username VARCHAR(80), email VARCHAR(255), password_hash TEXT,
    is_admin BOOLEAN DEFAULT FALSE, email_verified BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
  )`);
  await db.query(`CREATE TABLE providers (id VARCHAR(100) PRIMARY KEY, name TEXT, enabled BOOLEAN DEFAULT TRUE, base_url TEXT, format TEXT, endpoints JSONB)`);
  await db.query(`CREATE TABLE models (id VARCHAR(100) PRIMARY KEY, provider VARCHAR(100), name TEXT, upstream_model_id TEXT, alias TEXT,
    series VARCHAR(100) DEFAULT '', icon_url VARCHAR(500) DEFAULT '', benchmark_rankings JSONB NOT NULL DEFAULT '[]'::jsonb,
    enabled BOOLEAN DEFAULT TRUE)`);
  await db.query(`CREATE TABLE api_keys (id SERIAL PRIMARY KEY, user_id INTEGER, name TEXT,
    key_value TEXT, enabled BOOLEAN DEFAULT TRUE, current_model_id VARCHAR(100), expires_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP)`);
  await db.query(`CREATE TABLE teams (id SERIAL PRIMARY KEY, name TEXT, created_by INTEGER, settings JSONB DEFAULT '{}'::jsonb)`);
  await db.query('CREATE TABLE user_teams (user_id INTEGER, team_id INTEGER, PRIMARY KEY (user_id, team_id))');
  await db.query(`CREATE TABLE team_models (team_id INTEGER, model_id VARCHAR(100),
    enabled BOOLEAN DEFAULT TRUE, PRIMARY KEY (team_id, model_id))`);
  await db.query(`CREATE TABLE api_key_request_model_bindings (
    id SERIAL PRIMARY KEY, api_key_id INTEGER NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
    request_model_name VARCHAR(255) NOT NULL, harness VARCHAR(32),
    model_id VARCHAR(100) NOT NULL REFERENCES models(id) ON DELETE CASCADE,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    ${legacy ? '' : ', last_used_at TIMESTAMPTZ'}${legacy ? ',\n UNIQUE (api_key_id, request_model_name, harness)' : ''}
  )`);
  if (!legacy) {
    await db.query('CREATE UNIQUE INDEX idx_akrm_general_unique ON api_key_request_model_bindings(api_key_id, request_model_name) WHERE harness IS NULL');
    await db.query('CREATE UNIQUE INDEX idx_akrm_harness_unique ON api_key_request_model_bindings(api_key_id, request_model_name, harness) WHERE harness IS NOT NULL');
  }
  await db.query('CREATE TABLE api_key_members (api_key_id INTEGER, user_id INTEGER, PRIMARY KEY (api_key_id, user_id))');
  await db.query('CREATE TABLE api_key_harness_models (api_key_id INTEGER, harness VARCHAR(32), model_id VARCHAR(100), created_at TIMESTAMPTZ, updated_at TIMESTAMPTZ, PRIMARY KEY (api_key_id, harness))');
  await db.query("INSERT INTO users (username) VALUES ('binding')");
  await db.query("INSERT INTO providers (id,name) VALUES ('provider','Provider')");
  await db.query("INSERT INTO teams (id,name) VALUES (1,'Team')");
  await db.query('INSERT INTO user_teams VALUES (1,1)');
  await db.query("INSERT INTO models (id,provider,name) VALUES ('a','provider','A'),('b','provider','B')");
  await db.query('INSERT INTO team_models VALUES (1,\'a\',TRUE),(1,\'b\',TRUE)');
  await db.query("INSERT INTO api_keys (id,user_id,name,current_model_id) VALUES (1,1,'key','a')");
}

(async () => {
  const cluster = createIsolatedPostgres('request-binding');
  const connection = cluster.connection;
  const oldEnv = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (/^(CR(?:W)?_|DATABASE_URL$|PG(HOST|PORT|USER|PASSWORD|DATABASE)$)/.test(key)) delete process.env[key];
  }
  Object.assign(process.env, {
    CR_DB_HOST: connection.host, CR_DB_PORT: String(connection.port), CR_DB_NAME: connection.database,
    CR_DB_USER: connection.user, CR_DB_PASSWORD: connection.password, CR_RUNTIME: 'server',
  });
  const db = new Pool({ ...connection, max: 4 });
  let dbModule;
  try {
    const { pool } = require('../models/database');
    if (!pool.end) pool.end = () => Promise.resolve();
    await cluster.assertIsolation(db);
    await seedSchema(db, true);
    dbModule = require('../models/database');
    const seeded = await db.query("INSERT INTO api_key_request_model_bindings (api_key_id,request_model_name,harness,model_id,created_at) VALUES (1,'legacy','codex','a','2025-01-02T03:04:05Z') RETURNING created_at");
    dbModule = require('../models/database');
    const migrations = require('../db/migrations/api-keys');
    await migrations.ensureApiKeyRequestModelBindingsTable();
    await migrations.ensureApiKeyRequestModelBindingsTable();
    // 空库上的兼容索引：旧表只有一个包含 NULL 的 UNIQUE 约束，
    // 需要在转换前显式删除，否则通用规则和专属规则仍不能并存。
    await db.query('ALTER TABLE api_key_request_model_bindings DROP CONSTRAINT IF EXISTS api_key_request_model_bindings_api_key_id_request_model_name_harness_key');
    await db.query('ALTER TABLE api_key_request_model_bindings DROP CONSTRAINT IF EXISTS api_key_request_model_bindings_api_key_id_request_model_name_harnes_key');
    await db.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_akrm_exact_unique ON api_key_request_model_bindings(api_key_id, request_model_name, (COALESCE(harness, \'\')), (harness IS NULL))');
    const columns = await db.query("SELECT data_type FROM information_schema.columns WHERE table_name='api_key_request_model_bindings' AND column_name='last_used_at'");
    assert.equal(columns.rows[0].data_type, 'timestamp with time zone');

    // 绕过 HTTP/session 启动，仅替换认证身份，真实执行路由、事务和缓存失效。
    const bindingsRoute = require('../routes/user/keys-models');
    const server = express();
    server.use(require('express').json());
    server.use((req, res, next) => {
      req.session = { user: { id: Number(req.headers['x-test-user'] || 1), username: 'fixture', isAdmin: false } };
      const originalJson = res.json;
      res.json = function (body) { return originalJson.call(this, Array.isArray(body) ? [{ ...body[0], permissions: ['gateway.chat'] }] : body); };
      next();
    });
    server.use('/api/user', bindingsRoute);
    const listener = await new Promise(resolve => { const handle = server.listen(0, '127.0.0.1', () => resolve(handle)); });
    const base = `http://127.0.0.1:${listener.address().port}`;
    const keyCache = require('../routes/gateway/api-key-cache');
    try {
      const { markRequestModelBindingUsed } = require('../routes/gateway/model-queue');
      const apiKeyCache = require('../routes/gateway/api-key-cache');
      apiKeyCache.setCachedApiKey('fixture-sentinel', { keyId: 1, userId: 1 });
      let response = await fetch(`${base}/api/user/api-keys/1/request-model-bindings`, {
        method: 'PUT', headers: { 'content-type': 'application/json', 'x-test-user': '1' }, body: JSON.stringify({ bindings: [
          { requestModelName: 'legacy', harness: 'codex', modelId: 'b' },
          { requestModelName: 'legacy', harness: null, modelId: 'a' },
          { requestModelName: 'NEW', harness: null, modelId: 'a' },
        ] }),
      });
      const savedResponse = await response.json();
      assert.equal(response.status, 200, JSON.stringify(savedResponse));
      assert.equal(savedResponse.bindings[0].requestModelName, 'legacy');
      assert.equal(savedResponse.bindings[0].request_model_name, 'legacy');
      assert.equal(savedResponse.bindings[0].modelId, 'b');
      assert.equal(savedResponse.bindings[0].model_id, 'b');
      assert.equal(savedResponse.bindings[0].name, 'B');
      assert.equal(savedResponse.bindings[0].provider_name, 'Provider');
      assert.equal(savedResponse.bindings[0].providerName, 'Provider');
      assert.ok(savedResponse.bindings[0].createdAt);
      assert.equal(savedResponse.bindings[0].created_at, savedResponse.bindings[0].createdAt);
      assert.equal(savedResponse.bindings[0].lastUsedAt, null);
      assert.equal(savedResponse.bindings[0].last_used_at, null);
      assert.equal(apiKeyCache.getCachedApiKey('fixture-sentinel'), null);
      const saved = await db.query("SELECT * FROM api_key_request_model_bindings ORDER BY request_model_name, harness DESC NULLS LAST");
      assert.equal(saved.rowCount, 3);
      assert.equal(saved.rows[0].created_at.getTime(), seeded.rows[0].created_at.getTime());
      assert.equal(saved.rows[0].model_id, 'b');
      assert.equal(saved.rows[1].request_model_name, 'legacy');
      assert.equal(saved.rows[1].harness, null);
      assert.equal(saved.rows[2].request_model_name, 'new');
      assert.ok(saved.rows[2].created_at);
      await markRequestModelBindingUsed({ keyId: 1 }, JSON.stringify(['codex', 'legacy']));
      const used = (await db.query("SELECT last_used_at FROM api_key_request_model_bindings WHERE request_model_name='legacy' AND harness='codex'")).rows[0].last_used_at;
      assert.ok(used);
      assert.equal((await db.query("SELECT last_used_at FROM api_key_request_model_bindings WHERE request_model_name='new'")).rows[0].last_used_at, null);
      for (const bindings of [
        [{ requestModelName: 'new', modelId: 'missing' }],
        [{ requestModelName: 'replacement', modelId: 'a' }, { requestModelName: 'bad', modelId: 'missing' }],
      ]) {
        response = await fetch(`${base}/api/user/api-keys/1/request-model-bindings`, {
          method: 'PUT', headers: { 'content-type': 'application/json', 'x-test-user': '1' }, body: JSON.stringify({ bindings }),
        });
        assert.equal(response.status, 404);
        assert.equal((await db.query('SELECT count(*)::int FROM api_key_request_model_bindings')).rows[0].count, 3);
      }
      // 普通成员可编辑授权共享 Key，但不能绑定未获权的模型。
      await db.query("INSERT INTO users (id,username) VALUES (2,'member')");
      await db.query('INSERT INTO api_key_members VALUES (1,2)');
      await db.query("DELETE FROM team_models WHERE model_id='b'");
      // 通过独立认证入口模拟成员；所有授权和写事务均走真实的 keys-models 路由。
      const memberServer = express();
      memberServer.use(require('express').json());
      memberServer.use((req, res, next) => { req.session = { user: { id: 2, username: 'member', isAdmin: false } }; next(); });
      memberServer.use('/api/user', bindingsRoute);
      const memberHandle = await new Promise(resolve => { const handle = memberServer.listen(0, '127.0.0.1', () => resolve(handle)); });
      try {
        response = await fetch(`http://127.0.0.1:${memberHandle.address().port}/api/user/api-keys/1/request-model-bindings`, {
          method: 'PUT', headers: { 'content-type': 'application/json', 'x-test-user': '2' }, body: JSON.stringify({ bindings: [{ requestModelName: 'legacy', harness: 'codex', modelId: 'b' }] }),
        });
        assert.equal(response.status, 403);
        const reader = await fetch(`http://127.0.0.1:${memberHandle.address().port}/api/user/api-keys/1/request-model-bindings`, { headers: { 'x-test-user': '2' } });
        assert.equal(reader.status, 200);
        const read = await reader.json();
        assert.equal(read.bindings.find(item => item.request_model_name === 'legacy' && item.harness === 'codex').last_used_at, used.toISOString());
        assert.ok(read.bindings.find(item => item.request_model_name === 'new').created_at);
        assert.equal(read.bindings.find(item => item.request_model_name === 'new').requestModelName, 'new');
        assert.equal(read.bindings.find(item => item.request_model_name === 'new').provider_name, 'Provider');
      } finally { await new Promise(resolve => memberHandle.close(resolve)); }
    } finally {
      await new Promise(resolve => listener.close(resolve));
    }
    console.log('PASS: migration, saved mapping timestamps, hit update and failed-save rollback');
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key];
    Object.assign(process.env, oldEnv);
    await db.end();
    if (dbModule && dbModule.pool && dbModule.pool.end) dbModule.pool.end().catch(() => {});

    cluster.stop();
    setTimeout(() => process.exit(process.exitCode || 0), 300).unref();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
