'use strict';

// 快捷指令（Shortcuts）与虚拟模型（virtual/<id>）数据表。
// 同时负责把旧 routing_groups 数据迁移为「快捷指令 + 虚拟模型触发器 + 路由动作」，
// 并把 API Key 中的 group/<id> 引用改写到 virtual/<id>。

const crypto = require('crypto');

function shortHash(value) {
  return crypto.createHash('sha1').update(String(value || '')).digest('hex').slice(0, 12);
}

async function tableExists(db, name) {
  try {
    const r = await db.query(
      `SELECT 1 FROM information_schema.tables
        WHERE table_schema = current_schema() AND table_name = $1 LIMIT 1`,
      [name]
    );
    return r.rows.length > 0;
  } catch (_) {
    return false;
  }
}

function legacyActions(row) {
  return [{
    id: 'route',
    type: 'route',
    config: {
      routing: row.routing || 'order',
      members: Array.isArray(row.members) ? row.members : [],
      rules: Array.isArray(row.rules) ? row.rules : [],
      classifier: row.classifier_model_id || '',
      template: row.template || '',
    },
  }];
}

async function migrateLegacyRoutingGroups(db) {
  if (!await tableExists(db, 'routing_groups')) return;
  let rows = [];
  try {
    rows = (await db.query('SELECT * FROM routing_groups ORDER BY created_at ASC, id ASC')).rows;
  } catch (_) {
    return;
  }
  for (const row of rows) {
    if (row.user_id == null) {
      // 旧全局组没有所有者，不自动发布为个人虚拟模型。
      continue;
    }
    const config = { version: 1, variables: {}, actions: legacyActions(row), output: {} };
    await db.query(
      `INSERT INTO shortcuts (id, user_id, name, description, icon, enabled, config, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, COALESCE($8, CURRENT_TIMESTAMP), CURRENT_TIMESTAMP)
       ON CONFLICT (id) DO NOTHING`,
      [
        row.id,
        row.user_id,
        row.name || row.id,
        row.note || '',
        'flash-20-regular',
        row.enabled !== false,
        JSON.stringify(config),
        row.created_at || null,
      ]
    );
    const triggerId = `vm-${shortHash(row.id)}`;
    await db.query(
      `INSERT INTO shortcut_triggers (id, shortcut_id, type, enabled, config)
       VALUES ($1, $2, 'virtual_model', $3, $4::jsonb)
       ON CONFLICT (shortcut_id) WHERE type = 'virtual_model' DO NOTHING`,
      [triggerId, row.id, row.enabled !== false, JSON.stringify({
        name: row.name || row.id,
        description: row.note || '',
        legacy_group_id: row.id,
      })]
    ).catch(async () => {
      await db.query(
        `INSERT INTO shortcut_triggers (id, shortcut_id, type, enabled, config)
         SELECT $1, $2, 'virtual_model', $3, $4::jsonb
          WHERE NOT EXISTS (
            SELECT 1 FROM shortcut_triggers WHERE shortcut_id = $2 AND type = 'virtual_model'
          )`,
        [triggerId, row.id, row.enabled !== false, JSON.stringify({
          name: row.name || row.id,
          description: row.note || '',
          legacy_group_id: row.id,
        })]
      );
    });
    const cursor = Number(row.rotate_cursor) || 0;
    if (cursor > 0) {
      await db.query(
        `INSERT INTO shortcut_runtime_state (shortcut_id, action_id, key, value, updated_at)
         VALUES ($1, 'route', 'rotate_cursor', $2::jsonb, NOW())
         ON CONFLICT (shortcut_id, action_id, key) DO UPDATE SET value = $2::jsonb, updated_at = NOW()`,
        [row.id, JSON.stringify(cursor)]
      );
    }
  }
  // API Key 各处对旧请求名的引用改写为 virtual/<id>
  const columns = [
    ['api_keys', 'current_model_id'],
    ['api_key_models', 'model_id'],
    ['api_key_harness_models', 'model_id'],
    ['api_key_request_model_bindings', 'model_id'],
  ];
  for (const [table, column] of columns) {
    if (!await tableExists(db, table)) continue;
    await db.query(
      `UPDATE ${table}
          SET ${column} = 'virtual/' || substring(${column} from 7)
        WHERE ${column} ILIKE 'group/%'`
    );
  }
  await db.query('DROP TABLE IF EXISTS routing_groups');
}

async function ensureShortcutSchema(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS shortcuts (
      id VARCHAR(100) PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name VARCHAR(255) NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      icon VARCHAR(64) NOT NULL DEFAULT '',
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      config JSONB NOT NULL DEFAULT '{"version":1,"variables":{},"actions":[],"output":{}}'::jsonb,
      draft BOOLEAN NOT NULL DEFAULT FALSE,
      draft_payload JSONB,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_shortcuts_user ON shortcuts(user_id);
  `);
  await db.query(`ALTER TABLE shortcuts ADD COLUMN IF NOT EXISTS draft BOOLEAN NOT NULL DEFAULT FALSE`);
  await db.query(`ALTER TABLE shortcuts ADD COLUMN IF NOT EXISTS draft_payload JSONB`);
  await db.query(`ALTER TABLE shortcuts ADD COLUMN IF NOT EXISTS managed_by VARCHAR(32) NOT NULL DEFAULT 'user'`);
  await db.query(`ALTER TABLE shortcuts ADD COLUMN IF NOT EXISTS auto_meta JSONB`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_shortcuts_managed_by ON shortcuts(managed_by)`);
  await db.query(`ALTER TABLE shortcuts ADD COLUMN IF NOT EXISTS folder_id VARCHAR(100)`);
  await db.query(`ALTER TABLE shortcuts ADD COLUMN IF NOT EXISTS tags JSONB NOT NULL DEFAULT '[]'::jsonb`);
  await db.query(`ALTER TABLE shortcuts ADD COLUMN IF NOT EXISTS favorite BOOLEAN NOT NULL DEFAULT FALSE`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_shortcuts_folder ON shortcuts(user_id, folder_id)`);
  await db.query(`
    CREATE TABLE IF NOT EXISTS shortcut_folders (
      id VARCHAR(100) PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name VARCHAR(200) NOT NULL,
      icon VARCHAR(64) NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_shortcut_folders_user ON shortcut_folders(user_id, sort_order);
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS shortcut_secrets (
      id BIGSERIAL PRIMARY KEY,
      shortcut_id VARCHAR(100) NOT NULL REFERENCES shortcuts(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL,
      name VARCHAR(100) NOT NULL,
      value_encrypted TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (shortcut_id, name)
    );
    CREATE INDEX IF NOT EXISTS idx_shortcut_secrets_shortcut ON shortcut_secrets(shortcut_id);
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS shortcut_state (
      shortcut_id VARCHAR(100) NOT NULL REFERENCES shortcuts(id) ON DELETE CASCADE,
      key VARCHAR(200) NOT NULL,
      value JSONB,
      expires_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (shortcut_id, key)
    );
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS shortcut_webhook_logs (
      id BIGSERIAL PRIMARY KEY,
      shortcut_id VARCHAR(100) NOT NULL,
      trigger_id VARCHAR(100),
      status VARCHAR(16) NOT NULL DEFAULT 'success',
      status_code INTEGER NOT NULL DEFAULT 200,
      input JSONB,
      output JSONB,
      error TEXT,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      ip VARCHAR(128) NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_shortcut_webhook_logs_shortcut ON shortcut_webhook_logs(shortcut_id, created_at DESC);
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS shortcut_events (
      id BIGSERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      event VARCHAR(100) NOT NULL,
      event_key VARCHAR(300) NOT NULL UNIQUE,
      payload JSONB,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_shortcut_events_user ON shortcut_events(user_id, created_at DESC);
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS shortcut_versions (
      id BIGSERIAL PRIMARY KEY,
      shortcut_id VARCHAR(100) NOT NULL REFERENCES shortcuts(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      payload JSONB NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_shortcut_versions_shortcut ON shortcut_versions(shortcut_id, id DESC);
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS shortcut_triggers (
      id VARCHAR(100) PRIMARY KEY,
      shortcut_id VARCHAR(100) NOT NULL REFERENCES shortcuts(id) ON DELETE CASCADE,
      type VARCHAR(24) NOT NULL,
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      config JSONB NOT NULL DEFAULT '{}'::jsonb,
      token_hash VARCHAR(128),
      token_encrypted TEXT,
      next_run_at TIMESTAMPTZ,
      last_run_at TIMESTAMPTZ,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_shortcut_triggers_shortcut ON shortcut_triggers(shortcut_id);
    CREATE INDEX IF NOT EXISTS idx_shortcut_triggers_type ON shortcut_triggers(type);
    CREATE INDEX IF NOT EXISTS idx_shortcut_triggers_next ON shortcut_triggers(next_run_at) WHERE next_run_at IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_shortcut_triggers_virtual ON shortcut_triggers(shortcut_id) WHERE type = 'virtual_model';
  `);
  await db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_shortcut_triggers_token_hash
      ON shortcut_triggers(token_hash) WHERE token_hash IS NOT NULL;
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS shortcut_runs (
      id BIGSERIAL PRIMARY KEY,
      shortcut_id VARCHAR(100) REFERENCES shortcuts(id) ON DELETE SET NULL,
      user_id INTEGER,
      trigger_id VARCHAR(100),
      trigger_type VARCHAR(24) NOT NULL DEFAULT 'manual',
      status VARCHAR(16) NOT NULL DEFAULT 'running',
      input JSONB,
      output JSONB,
      error TEXT,
      started_at TIMESTAMPTZ DEFAULT NOW(),
      finished_at TIMESTAMPTZ,
      duration_ms INTEGER,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_shortcut_runs_shortcut ON shortcut_runs(shortcut_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_shortcut_runs_user ON shortcut_runs(user_id, created_at DESC);
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS shortcut_run_steps (
      id BIGSERIAL PRIMARY KEY,
      run_id BIGINT NOT NULL REFERENCES shortcut_runs(id) ON DELETE CASCADE,
      step_index INTEGER NOT NULL,
      action_id VARCHAR(100),
      action_type VARCHAR(32),
      status VARCHAR(16) NOT NULL DEFAULT 'success',
      input JSONB,
      output JSONB,
      error TEXT,
      started_at TIMESTAMPTZ DEFAULT NOW(),
      finished_at TIMESTAMPTZ,
      duration_ms INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_shortcut_run_steps_run ON shortcut_run_steps(run_id, step_index);
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS shortcut_run_artifacts (
      id BIGSERIAL PRIMARY KEY,
      run_id BIGINT NOT NULL REFERENCES shortcut_runs(id) ON DELETE CASCADE,
      name VARCHAR(255) NOT NULL,
      mime VARCHAR(128) NOT NULL DEFAULT 'application/octet-stream',
      size INTEGER NOT NULL DEFAULT 0,
      content BYTEA,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_shortcut_run_artifacts_run ON shortcut_run_artifacts(run_id);
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS shortcut_runtime_state (
      shortcut_id VARCHAR(100) NOT NULL REFERENCES shortcuts(id) ON DELETE CASCADE,
      action_id VARCHAR(100) NOT NULL DEFAULT '',
      key VARCHAR(64) NOT NULL,
      value JSONB,
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (shortcut_id, action_id, key)
    );
  `);

  // 供应商计费方式：'' 自动 / 'plan' 订阅或 Token 套餐 / 'payg' 按量付费
  await db.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS billing_kind VARCHAR(16) NOT NULL DEFAULT ''`);
  // 模型目录元数据（模板按价格/发布日期/能力推导强弱与便宜模型）
  await db.query(`ALTER TABLE models ADD COLUMN IF NOT EXISTS release_date DATE`);
  await db.query(`ALTER TABLE models ADD COLUMN IF NOT EXISTS reasoning BOOLEAN`);
  await db.query(`ALTER TABLE models ADD COLUMN IF NOT EXISTS supports_images BOOLEAN`);
  // 虚拟模型 / 旧路由组引用不是 models 表中的行，移除对 models 的外键约束。
  for (const [table, constraint] of [
    ['api_key_models', 'api_key_models_model_id_fkey'],
    ['api_key_harness_models', 'api_key_harness_models_model_id_fkey'],
    ['api_key_request_model_bindings', 'api_key_request_model_bindings_model_id_fkey'],
  ]) {
    await db.query(`ALTER TABLE IF EXISTS ${table} DROP CONSTRAINT IF EXISTS ${constraint}`);
  }

  await migrateLegacyRoutingGroups(db);
}

module.exports = { ensureShortcutSchema, ensureRoutingGroupSchema: ensureShortcutSchema, migrateLegacyRoutingGroups };
