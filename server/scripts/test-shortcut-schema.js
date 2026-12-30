'use strict';

// 在一次性 PostgreSQL 集群上验证快捷指令 schema 幂等性、旧路由组迁移与 API Key 引用改写。
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');
const { ensureShortcutSchema } = require('../utils/shortcut-schema');

async function main() {
  const cluster = createIsolatedPostgres('shortcut-schema');
  const pool = new Pool({ ...cluster.connection, max: 3 });
  try {
    await cluster.assertIsolation(pool);
    await pool.query(`
      CREATE TABLE users (id serial PRIMARY KEY, username text);
      CREATE TABLE providers (id varchar(100) PRIMARY KEY, name text);
      CREATE TABLE models (id varchar(100) PRIMARY KEY, provider varchar(100));
      CREATE TABLE api_keys (id serial PRIMARY KEY, user_id int, current_model_id varchar(100));
      CREATE TABLE api_key_models (id serial PRIMARY KEY, api_key_id int, model_id varchar(100));
      CREATE TABLE api_key_harness_models (id serial PRIMARY KEY, api_key_id int, harness text, model_id varchar(100));
      CREATE TABLE api_key_request_model_bindings (id serial PRIMARY KEY, api_key_id int, request_model_name text, model_id varchar(100));
      CREATE TABLE routing_groups (
        id varchar(100) PRIMARY KEY,
        user_id int REFERENCES users(id) ON DELETE CASCADE,
        name varchar(255),
        note text,
        enabled boolean DEFAULT TRUE,
        routing varchar(32) DEFAULT 'order',
        members jsonb DEFAULT '[]'::jsonb,
        rules jsonb DEFAULT '[]'::jsonb,
        classifier_model_id varchar(100) DEFAULT '',
        template varchar(64) DEFAULT '',
        rotate_cursor int DEFAULT 0,
        created_at timestamp DEFAULT CURRENT_TIMESTAMP
      );
    `);
    await pool.query("INSERT INTO users (username) VALUES ('u1')");
    await pool.query(`
      INSERT INTO routing_groups (id, user_id, name, note, enabled, routing, members, rules, rotate_cursor)
      VALUES ('g1', 1, '智能分流', '测试备注', TRUE, 'rotate', '[{"model_id":"m1","enabled":true,"weight":1}]'::jsonb, '[]'::jsonb, 3)
    `);
    await pool.query("INSERT INTO api_keys (user_id, current_model_id) VALUES (1, 'group/g1')");
    await pool.query("INSERT INTO api_key_models (api_key_id, model_id) VALUES (1, 'group/g1')");
    await pool.query("INSERT INTO api_key_harness_models (api_key_id, harness, model_id) VALUES (1, 'claude_code', 'group/g1')");
    await pool.query("INSERT INTO api_key_request_model_bindings (api_key_id, request_model_name, model_id) VALUES (1, 'fast', 'group/g1')");

    await ensureShortcutSchema(pool);
    await ensureShortcutSchema(pool);
    const cols = async (t) => (await pool.query('SELECT column_name FROM information_schema.columns WHERE table_name = $1', [t])).rows.map(r => r.column_name);

    assert.ok((await cols('providers')).includes('billing_kind'), 'providers.billing_kind added');
    const modelCols = await cols('models');
    for (const c of ['release_date', 'reasoning', 'supports_images']) assert.ok(modelCols.includes(c), `models.${c} added`);

    const tables = (await pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'")).rows.map(r => r.table_name);
    for (const t of ['shortcuts', 'shortcut_triggers', 'shortcut_runs', 'shortcut_run_steps', 'shortcut_run_artifacts', 'shortcut_runtime_state',
      'shortcut_folders', 'shortcut_secrets', 'shortcut_state', 'shortcut_webhook_logs', 'shortcut_events', 'shortcut_versions']) {
      assert.ok(tables.includes(t), `${t} exists`);
    }
    assert.ok(!tables.includes('routing_groups'), 'legacy routing_groups dropped');

    const shortcutCols = await cols('shortcuts');
    assert.ok(shortcutCols.includes('draft'), 'shortcuts.draft added');
    assert.ok(shortcutCols.includes('draft_payload'), 'shortcuts.draft_payload added');
    for (const c of ['folder_id', 'tags', 'favorite']) assert.ok(shortcutCols.includes(c), `shortcuts.${c} added`);

    const shortcut = (await pool.query("SELECT * FROM shortcuts WHERE id = 'g1'")).rows[0];
    assert.ok(shortcut, 'legacy group migrated to shortcut');
    assert.equal(shortcut.user_id, 1);
    assert.equal(shortcut.name, '智能分流');
    assert.equal(shortcut.enabled, true);
    assert.equal(shortcut.config.actions[0].type, 'route');
    assert.equal(shortcut.config.actions[0].config.routing, 'rotate');
    assert.equal(shortcut.config.actions[0].config.members[0].model_id, 'm1');

    const trigger = (await pool.query("SELECT * FROM shortcut_triggers WHERE shortcut_id = 'g1' AND type = 'virtual_model'")).rows[0];
    assert.ok(trigger, 'virtual_model trigger created');
    assert.equal(trigger.config.name, '智能分流');

    const cursor = (await pool.query("SELECT value FROM shortcut_runtime_state WHERE shortcut_id = 'g1' AND action_id = 'route' AND key = 'rotate_cursor'")).rows[0];
    assert.equal(Number(cursor.value), 3);

    assert.equal((await pool.query('SELECT current_model_id FROM api_keys WHERE id = 1')).rows[0].current_model_id, 'virtual/g1');
    assert.equal((await pool.query('SELECT model_id FROM api_key_models WHERE api_key_id = 1')).rows[0].model_id, 'virtual/g1');
    assert.equal((await pool.query('SELECT model_id FROM api_key_harness_models WHERE api_key_id = 1')).rows[0].model_id, 'virtual/g1');
    assert.equal((await pool.query('SELECT model_id FROM api_key_request_model_bindings WHERE api_key_id = 1')).rows[0].model_id, 'virtual/g1');

    // 外键已移除：可写入虚拟模型引用
    await pool.query("INSERT INTO api_key_models (api_key_id, model_id) VALUES (1, 'virtual/new-one')");

    // 用户删除级联清理 shortcut 与触发器
    await pool.query('DELETE FROM users WHERE id = 1');
    assert.equal((await pool.query('SELECT COUNT(*)::int AS c FROM shortcuts')).rows[0].c, 0, 'user delete cascades shortcuts');
    assert.equal((await pool.query('SELECT COUNT(*)::int AS c FROM shortcut_triggers')).rows[0].c, 0, 'cascade removes triggers');
    console.log('shortcut schema migration: ok');
  } finally {
    await pool.end();
    cluster.stop();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
