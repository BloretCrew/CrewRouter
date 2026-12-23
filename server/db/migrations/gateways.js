'use strict';

// 网关系统（gateways）及其与子供应商（providers）关联字段迁移。
// 幂等：CREATE/ALTER ... IF NOT EXISTS，由启动迁移与 init-db 调用。
const { pool: defaultPool } = require('../../models/database');
const Logger = require('../../logger');

async function ensureGatewaysSchema(db = defaultPool) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS gateways (
      id VARCHAR(100) PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      type VARCHAR(32) NOT NULL DEFAULT 'magpie',
      base_url VARCHAR(500) NOT NULL,
      api_key TEXT NOT NULL DEFAULT '',
      options JSONB NOT NULL DEFAULT '{}'::jsonb,
      model_sync_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      model_sync_interval_sec INTEGER NOT NULL DEFAULT 21600,
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      last_sync_at TIMESTAMPTZ,
      last_sync_ok BOOLEAN,
      last_sync_result JSONB,
      last_sync_error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await db.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS gateway_id VARCHAR(100) REFERENCES gateways(id) ON DELETE SET NULL`);
  await db.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS gateway_provider_key VARCHAR(200) NOT NULL DEFAULT ''`);
  await db.query(`ALTER TABLE providers ADD COLUMN IF NOT EXISTS gateway_kind VARCHAR(16) NOT NULL DEFAULT ''`);
  await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_providers_gateway_key ON providers (gateway_id, gateway_provider_key) WHERE gateway_id IS NOT NULL`);

  await db.query(`ALTER TABLE models ADD COLUMN IF NOT EXISTS model_kind VARCHAR(16) NOT NULL DEFAULT 'chat'`);

  Logger.info('[迁移] 网关系统表与子供应商关联字段已就绪');
}

module.exports = { ensureGatewaysSchema };
