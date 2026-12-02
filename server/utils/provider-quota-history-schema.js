'use strict';

async function ensureQuotaHistorySchema(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS provider_quota_accounts (
      id UUID PRIMARY KEY, identity TEXT NOT NULL UNIQUE, provider_id TEXT NOT NULL,
      label TEXT NOT NULL, scope TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), last_sample_at TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS provider_quota_account_providers (
      account_id UUID NOT NULL REFERENCES provider_quota_accounts(id), provider_id TEXT NOT NULL,
      active BOOLEAN NOT NULL DEFAULT TRUE, legacy BOOLEAN NOT NULL DEFAULT FALSE,
      last_attempt_at TIMESTAMPTZ, last_attempt_status TEXT, last_valid_at TIMESTAMPTZ,
      PRIMARY KEY(account_id,provider_id)
    );
    CREATE INDEX IF NOT EXISTS idx_quota_account_providers_active ON provider_quota_account_providers(provider_id,active);
    CREATE TABLE IF NOT EXISTS provider_quota_batches (
      batch_id TEXT PRIMARY KEY, provider_id TEXT NOT NULL, checked_at TIMESTAMPTZ NOT NULL,
      source TEXT NOT NULL, status TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS provider_quota_observations (
      id UUID PRIMARY KEY, batch_id TEXT NOT NULL REFERENCES provider_quota_batches(batch_id),
      provider_id TEXT NOT NULL, account_id UUID NOT NULL REFERENCES provider_quota_accounts(id),
      provider_name TEXT NOT NULL, source TEXT NOT NULL, checked_at TIMESTAMPTZ NOT NULL,
      observed_at TIMESTAMPTZ NOT NULL, status TEXT NOT NULL CHECK(status IN ('success','partial','failed')),
      error TEXT, quality JSONB NOT NULL DEFAULT '{}', aggregated_at TIMESTAMPTZ,
      UNIQUE(batch_id, account_id)
    );
    CREATE TABLE IF NOT EXISTS provider_quota_observation_items (
      id BIGSERIAL PRIMARY KEY, observation_id UUID NOT NULL REFERENCES provider_quota_observations(id) ON DELETE CASCADE,
      account_id UUID NOT NULL REFERENCES provider_quota_accounts(id), provider_id TEXT NOT NULL,
      observed_at TIMESTAMPTZ NOT NULL, kind TEXT NOT NULL, unit TEXT NOT NULL, window_key TEXT NOT NULL DEFAULT '',
      total NUMERIC, used NUMERIC, remaining NUMERIC, used_percent NUMERIC, resets_at TIMESTAMPTZ,
      quality JSONB NOT NULL DEFAULT '{}', UNIQUE(observation_id, kind, unit, window_key)
    );
    CREATE TABLE IF NOT EXISTS provider_quota_daily_agg (
      account_id UUID NOT NULL REFERENCES provider_quota_accounts(id), provider_id TEXT NOT NULL,
      provider_name TEXT NOT NULL, date DATE NOT NULL, kind TEXT NOT NULL, unit TEXT NOT NULL, window_key TEXT NOT NULL DEFAULT '',
      sample_count BIGINT NOT NULL DEFAULT 0, success_count BIGINT NOT NULL DEFAULT 0, failure_count BIGINT NOT NULL DEFAULT 0,
      first_observed_at TIMESTAMPTZ, last_observed_at TIMESTAMPTZ,
      first_total NUMERIC, last_total NUMERIC, first_used NUMERIC, last_used NUMERIC,
      first_remaining NUMERIC, last_remaining NUMERIC, first_used_percent NUMERIC, last_used_percent NUMERIC,
      observed_consumption NUMERIC, anomaly_count BIGINT NOT NULL DEFAULT 0, quality JSONB NOT NULL DEFAULT '{}',
      PRIMARY KEY(account_id, provider_id, date, kind, unit, window_key)
    );
    ALTER TABLE provider_quota_daily_agg ADD COLUMN IF NOT EXISTS percent_change NUMERIC;
    CREATE INDEX IF NOT EXISTS idx_quota_observation_provider_time ON provider_quota_observations(provider_id, observed_at DESC);
    CREATE INDEX IF NOT EXISTS idx_quota_observation_account_time ON provider_quota_observations(account_id, observed_at DESC);
    CREATE INDEX IF NOT EXISTS idx_quota_observation_checked_time ON provider_quota_observations(checked_at DESC,id DESC);
    CREATE INDEX IF NOT EXISTS idx_quota_observation_account_provider_checked
      ON provider_quota_observations(account_id,provider_id,checked_at DESC,id DESC);
    CREATE INDEX IF NOT EXISTS idx_quota_items_account_time ON provider_quota_observation_items(account_id, observed_at DESC);
    CREATE INDEX IF NOT EXISTS idx_quota_items_provider_time ON provider_quota_observation_items(provider_id, observed_at DESC);
    CREATE INDEX IF NOT EXISTS idx_quota_items_series_latest
      ON provider_quota_observation_items(account_id,kind,unit,window_key,observed_at DESC,id DESC);
    CREATE INDEX IF NOT EXISTS idx_quota_daily_provider_date ON provider_quota_daily_agg(provider_id, date);
    CREATE INDEX IF NOT EXISTS idx_quota_daily_series_latest
      ON provider_quota_daily_agg(account_id,kind,unit,window_key,last_observed_at DESC);
    CREATE INDEX IF NOT EXISTS idx_quota_daily_account_first_observed
      ON provider_quota_daily_agg(account_id,first_observed_at) WHERE kind != 'status' AND first_observed_at IS NOT NULL;
  `);
}

module.exports = { ensureQuotaHistorySchema };
