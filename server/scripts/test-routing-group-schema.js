'use strict';

// 驱动真实迁移函数，在一次性 PostgreSQL 集群上验证路由组 schema 的幂等性与外键处理。
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');
const { ensureRoutingGroupSchema } = require('../utils/routing-group-schema');

async function main() {
  const cluster = createIsolatedPostgres('routing-group-schema');
  const pool = new Pool({ ...cluster.connection, max: 3 });
  try {
    await cluster.assertIsolation(pool);
    await pool.query(`
      CREATE TABLE users (id serial PRIMARY KEY, username text);
      CREATE TABLE providers (id varchar(100) PRIMARY KEY, name text);
      CREATE TABLE models (id varchar(100) PRIMARY KEY, provider varchar(100));
      CREATE TABLE api_key_models (id serial PRIMARY KEY, api_key_id int, model_id varchar(100) REFERENCES models(id));
      CREATE TABLE api_key_harness_models (id serial PRIMARY KEY, api_key_id int, harness text, model_id varchar(100) REFERENCES models(id));
      CREATE TABLE api_key_request_model_bindings (id serial PRIMARY KEY, api_key_id int, request_model_name text, model_id varchar(100) REFERENCES models(id));
    `);
    await ensureRoutingGroupSchema(pool);
    await ensureRoutingGroupSchema(pool);
    const cols = async (t) => (await pool.query('SELECT column_name FROM information_schema.columns WHERE table_name = $1', [t])).rows.map(r => r.column_name);

    assert.ok((await cols('providers')).includes('billing_kind'), 'providers.billing_kind added');
    const modelCols = await cols('models');
    for (const c of ['release_date', 'reasoning', 'supports_images']) assert.ok(modelCols.includes(c), `models.${c} added`);
    const rgCols = await cols('routing_groups');
    for (const c of ['id', 'user_id', 'name', 'note', 'enabled', 'routing', 'members', 'rules', 'classifier_model_id', 'template', 'rotate_cursor']) {
      assert.ok(rgCols.includes(c), `routing_groups.${c} exists`);
    }

    // 外键已移除：API Key 队列/绑定可写入 group/<id> 引用
    await pool.query("INSERT INTO api_key_models (api_key_id, model_id) VALUES (1, 'group/abc')");
    await pool.query("INSERT INTO api_key_harness_models (api_key_id, harness, model_id) VALUES (1, 'claude_code', 'group/abc')");
    await pool.query("INSERT INTO api_key_request_model_bindings (api_key_id, request_model_name, model_id) VALUES (1, 'fast', 'group/abc')");
    const fks = await pool.query(`
      SELECT conname FROM pg_constraint
       WHERE conname LIKE '%model_id_fkey'
         AND conrelid IN ('api_key_models'::regclass, 'api_key_harness_models'::regclass, 'api_key_request_model_bindings'::regclass)
    `);
    assert.equal(fks.rows.length, 0, 'model_id foreign keys dropped');

    // 默认值与用户删除级联
    await pool.query("INSERT INTO users (username) VALUES ('u1')");
    await pool.query("INSERT INTO routing_groups (id, user_id, name, members) VALUES ('g1', 1, '测试', '[{\"model_id\":\"m1\"}]')");
    const row = (await pool.query("SELECT enabled, routing, template, rotate_cursor FROM routing_groups WHERE id = 'g1'")).rows[0];
    assert.equal(row.enabled, true);
    assert.equal(row.routing, 'order');
    assert.equal(row.template, '');
    assert.equal(row.rotate_cursor, 0);
    await pool.query('DELETE FROM users WHERE id = 1');
    assert.equal((await pool.query('SELECT COUNT(*)::int AS c FROM routing_groups')).rows[0].c, 0, 'user delete cascades groups');
    console.log('routing group schema migration: ok');
  } finally {
    await pool.end();
    cluster.stop();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
