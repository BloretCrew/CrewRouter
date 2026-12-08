'use strict';

const { pool } = require('../../models/database');

async function tableExists(db, name) {
  const result = await db.query('SELECT to_regclass($1) AS name', [`public.${name}`]);
  return Boolean(result.rows[0]?.name);
}

// 会话级 sudo（step-up 后的免二次验证窗口）与连接器配对元数据的幂等迁移。
async function ensureSudoSecuritySchema(db = pool) {
  if (!(await tableExists(db, 'users'))) return;

  await db.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS security_epoch INTEGER NOT NULL DEFAULT 0`);

  if (await tableExists(db, 'agent_connector_pairings')) {
    await db.query(`ALTER TABLE agent_connector_pairings ADD COLUMN IF NOT EXISTS name VARCHAR(100)`);
    await db.query(`ALTER TABLE agent_connector_pairings ADD COLUMN IF NOT EXISTS connector_id TEXT REFERENCES agent_connectors(id) ON DELETE SET NULL`);
    await db.query(`ALTER TABLE agent_connector_pairings ADD COLUMN IF NOT EXISTS purpose VARCHAR(16) NOT NULL DEFAULT 'pair'`);
    await db.query(`ALTER TABLE agent_connector_pairings ADD COLUMN IF NOT EXISTS replaces_connector_id TEXT`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_agent_connector_pairings_connector ON agent_connector_pairings (connector_id)`);
    await db.query(`CREATE INDEX IF NOT EXISTS idx_agent_connector_pairings_replaces ON agent_connector_pairings (replaces_connector_id) WHERE replaces_connector_id IS NOT NULL`);
  }

  // TOTP 时间步只能用一次：防止同一 6 位码在窗口内被重放换取多个 sudo 授权。
  await db.query(`
    CREATE TABLE IF NOT EXISTS security_totp_usage (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      time_step BIGINT NOT NULL,
      used_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, time_step)
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_security_totp_usage_used_at ON security_totp_usage (used_at)`);
}

module.exports = { ensureSudoSecuritySchema };
