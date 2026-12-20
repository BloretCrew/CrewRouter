'use strict';

const { pool } = require('../models/database');

/**
 * Blora Agent 群聊用到的表。可重复执行。
 * 依赖 users 表；需要在 ensureAgentSchema 之后执行（群消息不直接引用 agent_threads）。
 * @param {{ query: Function }} [db]
 */
async function ensureAgentGroupSchema(db = pool) {
  const users = await db.query("SELECT to_regclass('public.users') AS name");
  if (!users.rows[0]?.name) return;

  await db.query(`
    CREATE TABLE IF NOT EXISTS agent_groups (
      id SERIAL PRIMARY KEY,
      owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name VARCHAR(100) NOT NULL,
      trigger_mode VARCHAR(16) NOT NULL DEFAULT 'mention'
        CHECK (trigger_mode IN ('mention', 'always')),
      default_model_id VARCHAR(100) NOT NULL DEFAULT '',
      system_prompt TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_agent_groups_owner ON agent_groups (owner_id, updated_at DESC)`);

  await db.query(`
    CREATE TABLE IF NOT EXISTS agent_group_members (
      group_id INTEGER NOT NULL REFERENCES agent_groups(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role VARCHAR(16) NOT NULL DEFAULT 'member',
      joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_read_message_id BIGINT NOT NULL DEFAULT 0,
      PRIMARY KEY (group_id, user_id),
      CONSTRAINT agent_group_members_role_check CHECK (role IN ('owner', 'member'))
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_agent_group_members_user ON agent_group_members (user_id, joined_at DESC)`);

  await db.query(`
    CREATE TABLE IF NOT EXISTS agent_group_invites (
      id BIGSERIAL PRIMARY KEY,
      group_id INTEGER NOT NULL REFERENCES agent_groups(id) ON DELETE CASCADE,
      created_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      code_hash CHAR(64) NOT NULL UNIQUE,
      expires_at TIMESTAMPTZ NOT NULL,
      revoked_at TIMESTAMPTZ,
      used_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      used_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_agent_group_invites_group ON agent_group_invites (group_id, created_at DESC)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_agent_group_invites_expiry ON agent_group_invites (expires_at)`);

  await db.query(`
    CREATE TABLE IF NOT EXISTS agent_group_messages (
      id BIGSERIAL PRIMARY KEY,
      group_id INTEGER NOT NULL REFERENCES agent_groups(id) ON DELETE CASCADE,
      sender_type VARCHAR(16) NOT NULL,
      sender_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      content TEXT NOT NULL DEFAULT '',
      reasoning TEXT,
      reply_to_message_id BIGINT REFERENCES agent_group_messages(id) ON DELETE SET NULL,
      model_id VARCHAR(100),
      status VARCHAR(16) NOT NULL DEFAULT 'complete'
        CHECK (status IN ('streaming', 'complete', 'failed', 'cancelled')),
      error TEXT,
      client_message_id VARCHAR(100),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT agent_group_messages_sender_check CHECK (sender_type IN ('user', 'assistant', 'system'))
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_agent_group_messages_group ON agent_group_messages (group_id, id)`);
  await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_group_messages_client_id ON agent_group_messages (group_id, client_message_id) WHERE client_message_id IS NOT NULL`);

  await db.query(`
    CREATE TABLE IF NOT EXISTS agent_group_runs (
      id BIGSERIAL PRIMARY KEY,
      group_id INTEGER NOT NULL REFERENCES agent_groups(id) ON DELETE CASCADE,
      trigger_message_id BIGINT REFERENCES agent_group_messages(id) ON DELETE CASCADE,
      assistant_message_id BIGINT REFERENCES agent_group_messages(id) ON DELETE SET NULL,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      model_id VARCHAR(100) NOT NULL,
      request_id VARCHAR(100) NOT NULL,
      status VARCHAR(16) NOT NULL DEFAULT 'queued'
        CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
      error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (group_id, request_id)
    )
  `);
  await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_group_runs_one_running ON agent_group_runs (group_id) WHERE status = 'running'`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_agent_group_runs_group_status ON agent_group_runs (group_id, status, id)`);
}

module.exports = { ensureAgentGroupSchema };
