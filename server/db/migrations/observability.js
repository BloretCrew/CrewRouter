'use strict';

// 网关可观测性、会话诊断与 per-key 治理的增量迁移。
// 所有语句幂等；启动时在基础表就绪后执行。
const { pool } = require('../../models/database');
const Logger = require('../../logger');

async function ensureGatewayObservabilitySchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS gateway_route_traces (
      id BIGSERIAL PRIMARY KEY,
      trace_id UUID UNIQUE NOT NULL,
      logical_request_id UUID,
      user_id INTEGER,
      team_id INTEGER,
      api_key_id INTEGER,
      request_type TEXT,
      requested_model TEXT,
      model_queue JSONB NOT NULL DEFAULT '[]'::jsonb,
      selected_model TEXT,
      provider_id TEXT,
      status TEXT NOT NULL DEFAULT 'failed',
      http_status INTEGER,
      error_code TEXT,
      error_message TEXT,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      retry_count INTEGER NOT NULL DEFAULT 0,
      started_at TIMESTAMPTZ,
      ended_at TIMESTAMPTZ,
      total_ms INTEGER,
      ttft_ms INTEGER,
      usage_record_id BIGINT,
      request_source TEXT,
      session_key TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_gateway_route_traces_created ON gateway_route_traces(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_gateway_route_traces_user_created ON gateway_route_traces(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_gateway_route_traces_key_created ON gateway_route_traces(api_key_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_gateway_route_traces_usage ON gateway_route_traces(usage_record_id);
    CREATE INDEX IF NOT EXISTS idx_gateway_route_traces_logical ON gateway_route_traces(logical_request_id);

    CREATE TABLE IF NOT EXISTS gateway_route_attempts (
      id BIGSERIAL PRIMARY KEY,
      trace_id UUID NOT NULL,
      attempt_no INTEGER NOT NULL,
      stage TEXT NOT NULL DEFAULT 'model',
      model_id TEXT,
      upstream_model TEXT,
      provider_id TEXT,
      endpoint_label TEXT,
      endpoint_host TEXT,
      credential_fingerprint TEXT,
      status TEXT NOT NULL DEFAULT 'failed',
      http_status INTEGER,
      error_class TEXT,
      error_code TEXT,
      error_message TEXT,
      retryable BOOLEAN NOT NULL DEFAULT FALSE,
      retried BOOLEAN NOT NULL DEFAULT FALSE,
      is_final BOOLEAN NOT NULL DEFAULT FALSE,
      started_at TIMESTAMPTZ,
      ended_at TIMESTAMPTZ,
      duration_ms INTEGER,
      ttft_ms INTEGER,
      metrics JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_gateway_route_attempts_trace ON gateway_route_attempts(trace_id, attempt_no);
    CREATE INDEX IF NOT EXISTS idx_gateway_route_attempts_provider_time ON gateway_route_attempts(provider_id, created_at DESC);
  `);
  // 路由来源透明化：记录绑定引用与来源（key_queue / harness_override / virtual_expand / oauth_request_model 等）。
  await pool.query(`ALTER TABLE gateway_route_traces ADD COLUMN IF NOT EXISTS binding_source TEXT`);
  await pool.query(`ALTER TABLE gateway_route_traces ADD COLUMN IF NOT EXISTS bound_model TEXT`);
}

async function ensureModelsContextWindowColumn() {
  const exists = await pool.query("SELECT to_regclass('models') AS name");
  if (exists.rows[0]?.name) {
    await pool.query(`ALTER TABLE models ADD COLUMN IF NOT EXISTS context_window INTEGER`);
  }
}

async function ensureUsageBreakdownColumns() {
  const exists = await pool.query("SELECT to_regclass('usage_records') AS name");
  if (!exists.rows[0]?.name) return;
  await pool.query(`ALTER TABLE usage_records
    ADD COLUMN IF NOT EXISTS cache_creation_tokens INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS reasoning_tokens INTEGER DEFAULT 0,
    ADD COLUMN IF NOT EXISTS queued_ms INTEGER,
    ADD COLUMN IF NOT EXISTS masking_ms INTEGER,
    ADD COLUMN IF NOT EXISTS connect_send_ms INTEGER,
    ADD COLUMN IF NOT EXISTS error_message TEXT`);
}

async function ensureSessionSummaryVersionColumns() {
  const exists = await pool.query("SELECT to_regclass('session_summaries') AS name");
  if (!exists.rows[0]?.name) return;
  await pool.query(`ALTER TABLE session_summaries
    ADD COLUMN IF NOT EXISTS through_record_id BIGINT,
    ADD COLUMN IF NOT EXISTS through_created_at TIMESTAMP,
    ADD COLUMN IF NOT EXISTS record_count INTEGER,
    ADD COLUMN IF NOT EXISTS prompt_version TEXT`);
}

async function ensurePerKeyGovernanceSchema() {
  const keys = await pool.query("SELECT to_regclass('api_keys') AS name");
  if (keys.rows[0]?.name) {
    await pool.query(`ALTER TABLE api_keys
      ADD COLUMN IF NOT EXISTS max_concurrency INTEGER,
      ADD COLUMN IF NOT EXISTS no_queue BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS max_sessions INTEGER,
      ADD COLUMN IF NOT EXISTS session_idle_ttl_seconds INTEGER DEFAULT 1800`);
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS api_key_limits (
      id BIGSERIAL PRIMARY KEY,
      api_key_id INTEGER NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
      metric VARCHAR(16) NOT NULL CHECK(metric IN ('tokens','cost','requests')),
      "window" VARCHAR(16) NOT NULL CHECK("window" IN ('day','week','month')),
      limit_value NUMERIC(20,6) NOT NULL CHECK(limit_value > 0),
      model_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
      timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Shanghai',
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(api_key_id, metric, "window")
    );
    CREATE INDEX IF NOT EXISTS idx_api_key_limits_key ON api_key_limits(api_key_id);
    CREATE TABLE IF NOT EXISTS api_key_active_sessions (
      api_key_id INTEGER NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
      session_key TEXT NOT NULL,
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL,
      PRIMARY KEY (api_key_id, session_key)
    );
    CREATE INDEX IF NOT EXISTS idx_api_key_active_sessions_expiry ON api_key_active_sessions(api_key_id, expires_at);
    CREATE TABLE IF NOT EXISTS api_key_limit_usage (
      limit_id BIGINT NOT NULL REFERENCES api_key_limits(id) ON DELETE CASCADE,
      period_key TEXT NOT NULL,
      used NUMERIC(20,6) NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (limit_id, period_key)
    );
    CREATE INDEX IF NOT EXISTS idx_api_key_limit_usage_limit ON api_key_limit_usage(limit_id);
  `);
}

async function ensureUserSessionMetadataTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_session_metadata (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      session_key TEXT NOT NULL,
      display_name TEXT,
      starred BOOLEAN NOT NULL DEFAULT FALSE,
      archived BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (user_id, session_key)
    );
  `);
}

module.exports = {
  ensureGatewayObservabilitySchema,
  ensureModelsContextWindowColumn,
  ensureUsageBreakdownColumns,
  ensureSessionSummaryVersionColumns,
  ensurePerKeyGovernanceSchema,
  ensureUserSessionMetadataTable,
};
