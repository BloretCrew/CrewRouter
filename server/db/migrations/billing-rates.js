'use strict';

const { pool } = require('../../models/database');

async function ensureBillingRatesSchema(db = pool) {
  await db.query("ALTER TABLE providers ADD COLUMN IF NOT EXISTS billing_rates_url VARCHAR(1000) NOT NULL DEFAULT ''");
  await db.query(`CREATE TABLE IF NOT EXISTS billing_rate_quotes (
    id BIGSERIAL PRIMARY KEY,
    model_id VARCHAR(100) NOT NULL REFERENCES models(id) ON DELETE CASCADE,
    source VARCHAR(32) NOT NULL,
    provider_id VARCHAR(100) REFERENCES providers(id) ON DELETE CASCADE,
    upstream_model_id VARCHAR(255) NOT NULL,
    currency VARCHAR(3) NOT NULL,
    unit VARCHAR(32) NOT NULL,
    input_price NUMERIC(24,10) NOT NULL,
    output_price NUMERIC(24,10) NOT NULL,
    cached_input_price NUMERIC(24,10),
    image_input_price NUMERIC(24,10),
    fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_billing_rate_quotes_model_source_time ON billing_rate_quotes(model_id,source,fetched_at DESC)`);
  await db.query("ALTER TABLE billing_rate_quotes ADD COLUMN IF NOT EXISTS provider_id VARCHAR(100) REFERENCES providers(id) ON DELETE CASCADE");
  await db.query("ALTER TABLE billing_rate_quotes ADD COLUMN IF NOT EXISTS pricing_mode VARCHAR(16) NOT NULL DEFAULT 'token'");
  await db.query("ALTER TABLE billing_rate_quotes ADD COLUMN IF NOT EXISTS fixed_unit VARCHAR(32)");
  await db.query("ALTER TABLE billing_rate_quotes ADD COLUMN IF NOT EXISTS fixed_price NUMERIC(24,10)");
  await db.query("ALTER TABLE billing_rate_quotes ALTER COLUMN source TYPE VARCHAR(120)");
  await db.query('ALTER TABLE models ADD COLUMN IF NOT EXISTS automatic_billing_rates_enabled BOOLEAN NOT NULL DEFAULT FALSE');
  await db.query('ALTER TABLE models ADD COLUMN IF NOT EXISTS automatic_billing_rates_managed BOOLEAN NOT NULL DEFAULT FALSE');
  await db.query("ALTER TABLE models ADD COLUMN IF NOT EXISTS fixed_billing_unit VARCHAR(32) NOT NULL DEFAULT ''");
  await db.query(`CREATE TABLE IF NOT EXISTS billing_rate_model_aliases (
    model_id VARCHAR(100) PRIMARY KEY REFERENCES models(id) ON DELETE CASCADE,
    mode VARCHAR(16) NOT NULL DEFAULT 'reference',
    reference_source VARCHAR(120) NOT NULL DEFAULT '',
    reference_model_id VARCHAR(255) NOT NULL DEFAULT '',
    currency VARCHAR(3) NOT NULL DEFAULT 'USD',
    unit VARCHAR(32) NOT NULL DEFAULT 'per_million_tokens',
    input_price NUMERIC(24,10),
    output_price NUMERIC(24,10),
    cached_input_price NUMERIC(24,10),
    image_input_price NUMERIC(24,10),
    pricing_mode VARCHAR(16) NOT NULL DEFAULT 'token',
    fixed_unit VARCHAR(32) NOT NULL DEFAULT '',
    fixed_price NUMERIC(24,10),
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    note TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  await db.query(`CREATE TABLE IF NOT EXISTS billing_rate_source_status (source VARCHAR(120) PRIMARY KEY,status VARCHAR(32) NOT NULL,error TEXT,last_checked_at TIMESTAMPTZ,quote_count INTEGER NOT NULL DEFAULT 0)`);
  await db.query('ALTER TABLE billing_rate_source_status ADD COLUMN IF NOT EXISTS last_attempt_at TIMESTAMPTZ');
  await db.query("ALTER TABLE billing_rate_source_status ALTER COLUMN source TYPE VARCHAR(120)");
  await db.query("CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_rate_source_status_source_unique ON billing_rate_source_status(source)");
  await db.query('UPDATE billing_rate_source_status SET last_attempt_at=COALESCE(last_attempt_at,last_checked_at) WHERE last_attempt_at IS NULL');
  await db.query("DELETE FROM billing_rate_source_status WHERE source IN ('official','channel')");
  await db.query("DELETE FROM billing_rate_quotes WHERE source IN ('official','channel')");
  await db.query(`CREATE TABLE IF NOT EXISTS billing_rate_exchange_rates (id BIGSERIAL PRIMARY KEY,currency VARCHAR(3) NOT NULL,cny_per_unit NUMERIC(24,12) NOT NULL,source VARCHAR(100) NOT NULL,fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_billing_rate_exchange_currency_time ON billing_rate_exchange_rates(currency,fetched_at DESC)`);
  await db.query(`CREATE TABLE IF NOT EXISTS billing_rate_multiplier_history (id BIGSERIAL PRIMARY KEY,model_id VARCHAR(100) NOT NULL REFERENCES models(id) ON DELETE CASCADE,old_multiplier NUMERIC(14,6) NOT NULL,target_multiplier NUMERIC(14,6) NOT NULL,new_multiplier NUMERIC(14,6) NOT NULL,source VARCHAR(32) NOT NULL,details JSONB NOT NULL DEFAULT '{}'::jsonb,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  await db.query("ALTER TABLE billing_rate_multiplier_history ALTER COLUMN source TYPE VARCHAR(120)");
  await db.query(`CREATE INDEX IF NOT EXISTS idx_billing_rate_history_model_time ON billing_rate_multiplier_history(model_id,created_at DESC)`);
}

module.exports = { ensureBillingRatesSchema };
