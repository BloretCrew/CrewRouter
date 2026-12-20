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

  // ---- 第二期：群内 Agent 成员（云端 Blora + 群成员绑定的个人连接器 Agent） ----
  const threads = await db.query("SELECT to_regclass('public.agent_threads') AS name");
  const connectors = await db.query("SELECT to_regclass('public.agent_connectors') AS name");
  const connectorRuns = await db.query("SELECT to_regclass('public.agent_connector_runs') AS name");
  const hasThreads = Boolean(threads.rows[0]?.name);
  const hasConnectors = Boolean(connectors.rows[0]?.name);

  await db.query(`
    CREATE TABLE IF NOT EXISTS agent_group_agents (
      id SERIAL PRIMARY KEY,
      group_id INTEGER NOT NULL REFERENCES agent_groups(id) ON DELETE CASCADE,
      kind VARCHAR(16) NOT NULL CHECK (kind IN ('cloud', 'connector')),
      owner_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      connector_id TEXT ${hasConnectors ? 'REFERENCES agent_connectors(id) ON DELETE CASCADE' : ''},
      thread_id INTEGER ${hasThreads ? 'REFERENCES agent_threads(id) ON DELETE SET NULL' : 'INTEGER'},
      display_name VARCHAR(60) NOT NULL,
      mention_key VARCHAR(60) NOT NULL,
      is_default BOOLEAN NOT NULL DEFAULT FALSE,
      approval_policy VARCHAR(16) NOT NULL DEFAULT 'owner'
        CHECK (approval_policy IN ('owner', 'trigger', 'any')),
      status VARCHAR(16) NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'removed')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (group_id, mention_key)
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_agent_group_agents_group ON agent_group_agents (group_id) WHERE status = 'active'`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_agent_group_agents_thread ON agent_group_agents (thread_id) WHERE thread_id IS NOT NULL`);
  await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_group_agents_one_cloud ON agent_group_agents (group_id) WHERE kind = 'cloud'`);

  await db.query(`ALTER TABLE agent_group_messages ADD COLUMN IF NOT EXISTS agent_id INTEGER REFERENCES agent_group_agents(id) ON DELETE SET NULL`);
  await db.query(`ALTER TABLE agent_group_runs ADD COLUMN IF NOT EXISTS agent_id INTEGER REFERENCES agent_group_agents(id) ON DELETE SET NULL`);
  if (hasThreads) {
    await db.query(`ALTER TABLE agent_threads ADD COLUMN IF NOT EXISTS group_id INTEGER REFERENCES agent_groups(id) ON DELETE SET NULL`);
    await db.query(`ALTER TABLE agent_messages ADD COLUMN IF NOT EXISTS sender_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_agent_threads_group ON agent_threads (group_id) WHERE group_id IS NOT NULL`);
  }
  if (connectorRuns.rows[0]?.name) {
    await db.query(`ALTER TABLE agent_connector_runs ADD COLUMN IF NOT EXISTS trigger_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL`);
  }

  // 既有群补建云端 Blora Agent，并把历史 assistant 消息/运行归属到它。
  await db.query(`
    INSERT INTO agent_group_agents (group_id, kind, owner_user_id, display_name, mention_key, is_default, approval_policy)
    SELECT g.id, 'cloud', g.owner_id, 'Blora', 'blora', TRUE, 'owner'
    FROM agent_groups g
    WHERE NOT EXISTS (
      SELECT 1 FROM agent_group_agents a WHERE a.group_id = g.id AND a.kind = 'cloud'
    )
    ON CONFLICT (group_id, mention_key) DO NOTHING
  `);
  await db.query(`
    UPDATE agent_group_runs r SET agent_id = a.id
    FROM agent_group_agents a
    WHERE a.group_id = r.group_id AND a.kind = 'cloud' AND r.agent_id IS NULL
  `);
  await db.query(`
    UPDATE agent_group_messages m SET agent_id = a.id
    FROM agent_group_agents a
    WHERE a.group_id = m.group_id AND a.kind = 'cloud' AND m.agent_id IS NULL AND m.sender_type = 'assistant'
  `);
}

module.exports = { ensureAgentGroupSchema };
