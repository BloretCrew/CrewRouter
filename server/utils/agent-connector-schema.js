'use strict';

const { pool } = require('../models/database');

async function ensureAgentConnectorSchema(db = pool) {
  // The connector tables depend on users and agent_threads. Standalone
  // initialization calls this after both schemas, while test and migration
  // fixtures may call it directly with only their prerequisite tables present.
  const users = await db.query("SELECT to_regclass('public.users') AS name");
  const threads = await db.query("SELECT to_regclass('public.agent_threads') AS name");
  if (!users.rows[0]?.name || !threads.rows[0]?.name) return;
  await db.query(`
    CREATE TABLE IF NOT EXISTS agent_connectors (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name VARCHAR(100) NOT NULL,
      token_hash CHAR(64) NOT NULL UNIQUE,
      token_prefix VARCHAR(16) NOT NULL,
      status VARCHAR(16) NOT NULL DEFAULT 'active',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_seen_at TIMESTAMPTZ,
      revoked_at TIMESTAMPTZ
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_agent_connectors_user_status ON agent_connectors (user_id, status, created_at DESC)`);
  // OAuth 自助注册的连接器记录授权归属：authorization_id 非空时，撤销 OAuth
  // 授权（或授权行缺失）即视为连接器失效。不使用外键，避免 OAuth 表懒建造成
  // 初始化顺序依赖；鉴权时按 authorization_id 单独校验授权行。
  await db.query(`ALTER TABLE agent_connectors ADD COLUMN IF NOT EXISTS authorization_id BIGINT`);
  await db.query(`ALTER TABLE agent_connectors ADD COLUMN IF NOT EXISTS client_id TEXT`);
  await db.query(`ALTER TABLE agent_connectors ADD COLUMN IF NOT EXISTS source VARCHAR(16) NOT NULL DEFAULT 'pairing'`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_agent_connectors_authorization ON agent_connectors (authorization_id)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_agent_connectors_client ON agent_connectors (client_id)`);
  await db.query(`
    CREATE TABLE IF NOT EXISTS agent_connector_pairings (
      id BIGSERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      code_hash CHAR(64) NOT NULL UNIQUE,
      expires_at TIMESTAMPTZ NOT NULL,
      consumed_at TIMESTAMPTZ,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_agent_connector_pairings_user_created ON agent_connector_pairings (user_id, created_at DESC)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_agent_connector_pairings_expiry ON agent_connector_pairings (expires_at)`);
  await db.query(`
    CREATE TABLE IF NOT EXISTS agent_connector_runs (
      id BIGSERIAL PRIMARY KEY,
      thread_id INTEGER NOT NULL REFERENCES agent_threads(id) ON DELETE CASCADE,
      connector_id TEXT REFERENCES agent_connectors(id) ON DELETE SET NULL,
      user_id INTEGER NOT NULL,
      request_id VARCHAR(100) NOT NULL,
      run_id VARCHAR(100),
      status VARCHAR(16) NOT NULL,
      last_sequence INTEGER NOT NULL DEFAULT 0,
      prompt_digest CHAR(64) NOT NULL,
      reviewed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE(thread_id, request_id),
      CONSTRAINT agent_connector_runs_status_check CHECK (status IN ('running', 'succeeded', 'failed', 'cancelled', 'interrupted'))
    )
  `);
  await db.query(`ALTER TABLE agent_connector_runs ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ`);
  await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_connector_runs_one_running ON agent_connector_runs (thread_id) WHERE status = 'running'`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_agent_connector_runs_connector_status ON agent_connector_runs (connector_id, status)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_agent_connector_runs_thread_created ON agent_connector_runs (thread_id, created_at DESC)`);
  await db.query(`ALTER TABLE agent_messages ADD COLUMN IF NOT EXISTS connector_sequence INTEGER`);
  await db.query(`ALTER TABLE agent_threads ADD COLUMN IF NOT EXISTS connector_id TEXT REFERENCES agent_connectors(id) ON DELETE SET NULL`);
  await db.query(`ALTER TABLE agent_threads ADD COLUMN IF NOT EXISTS daemon_session_id VARCHAR(100)`);
  await db.query(`ALTER TABLE agent_threads ADD COLUMN IF NOT EXISTS connector_sequence INTEGER NOT NULL DEFAULT 0`);
  await db.query(`ALTER TABLE agent_threads ADD COLUMN IF NOT EXISTS permission_mode VARCHAR(32) NOT NULL DEFAULT ''`);
  await db.query(`ALTER TABLE agent_threads ADD COLUMN IF NOT EXISTS plan JSONB`);
  await db.query(`ALTER TABLE agent_threads ADD COLUMN IF NOT EXISTS kind VARCHAR(16) NOT NULL DEFAULT 'main' CHECK (kind IN ('main', 'side'))`);
  await db.query(`ALTER TABLE agent_threads ADD COLUMN IF NOT EXISTS parent_thread_id INTEGER REFERENCES agent_threads(id) ON DELETE CASCADE`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_agent_threads_parent_kind ON agent_threads (user_id, kind, parent_thread_id, updated_at DESC) WHERE mode = 'local'`);
  await db.query(`DROP INDEX IF EXISTS idx_agent_threads_connector_session`);
  await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_threads_user_connector_session ON agent_threads (user_id, connector_id, daemon_session_id) WHERE connector_id IS NOT NULL AND daemon_session_id IS NOT NULL`);
}

// 云端 Agent 授权：管理员在用户设置里为单个用户开通云端 Agent。授权只是
// 允许该用户绑定云端 Worker，不代表 Worker 已部署或用户可立即运行。
async function ensureCloudAgentUserSettings(db = pool) {
  const users = await db.query("SELECT to_regclass('public.users') AS name");
  if (!users.rows[0]?.name) return;
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS cloud_agent_enabled BOOLEAN NOT NULL DEFAULT FALSE`);
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS cloud_agent_mode VARCHAR(16) NOT NULL DEFAULT 'light'`);
  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS cloud_agent_workspace_quota_mb INTEGER NOT NULL DEFAULT 512`);
  await db.query(`ALTER TABLE users DROP CONSTRAINT IF EXISTS users_cloud_agent_mode_check`);
  await db.query(`
    ALTER TABLE users ADD CONSTRAINT users_cloud_agent_mode_check
      CHECK (cloud_agent_mode IN ('light', 'sandbox'))
  `);
  await db.query(`ALTER TABLE users DROP CONSTRAINT IF EXISTS users_cloud_agent_quota_check`);
  await db.query(`
    ALTER TABLE users ADD CONSTRAINT users_cloud_agent_quota_check
      CHECK (cloud_agent_workspace_quota_mb >= 0 AND cloud_agent_workspace_quota_mb <= 65536)
  `);
}

module.exports = { ensureAgentConnectorSchema, ensureCloudAgentUserSettings };
