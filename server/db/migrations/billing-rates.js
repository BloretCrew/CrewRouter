'use strict';

const { pool } = require('../../models/database');

async function ensureBillingRatesSchema() {
  await pool.query("ALTER TABLE providers ADD COLUMN IF NOT EXISTS billing_rates_url VARCHAR(1000) NOT NULL DEFAULT ''");
  await pool.query(`CREATE TABLE IF NOT EXISTS billing_rate_quotes (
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
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_billing_rate_quotes_model_source_time ON billing_rate_quotes(model_id,source,fetched_at DESC)`);
  await pool.query("ALTER TABLE billing_rate_quotes ADD COLUMN IF NOT EXISTS provider_id VARCHAR(100) REFERENCES providers(id) ON DELETE CASCADE");
  await pool.query("ALTER TABLE billing_rate_quotes ALTER COLUMN source TYPE VARCHAR(120)");
  await pool.query('ALTER TABLE models ADD COLUMN IF NOT EXISTS automatic_billing_rates_enabled BOOLEAN NOT NULL DEFAULT FALSE');
  await pool.query('ALTER TABLE models ADD COLUMN IF NOT EXISTS automatic_billing_rates_managed BOOLEAN NOT NULL DEFAULT FALSE');
  await pool.query(`CREATE TABLE IF NOT EXISTS billing_rate_source_status (source VARCHAR(120) PRIMARY KEY,status VARCHAR(32) NOT NULL,error TEXT,last_checked_at TIMESTAMPTZ,quote_count INTEGER NOT NULL DEFAULT 0)`);
  await pool.query('ALTER TABLE billing_rate_source_status ADD COLUMN IF NOT EXISTS last_attempt_at TIMESTAMPTZ');
  await pool.query("ALTER TABLE billing_rate_source_status ALTER COLUMN source TYPE VARCHAR(120)");
  await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_rate_source_status_source_unique ON billing_rate_source_status(source)");
  await pool.query('UPDATE billing_rate_source_status SET last_attempt_at=COALESCE(last_attempt_at,last_checked_at) WHERE last_attempt_at IS NULL');
  await pool.query("DELETE FROM billing_rate_source_status WHERE source IN ('official','channel')");
  await pool.query("DELETE FROM billing_rate_quotes WHERE source IN ('official','channel')");
  await pool.query(`CREATE TABLE IF NOT EXISTS billing_rate_exchange_rates (id BIGSERIAL PRIMARY KEY,currency VARCHAR(3) NOT NULL,cny_per_unit NUMERIC(24,12) NOT NULL,source VARCHAR(100) NOT NULL,fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_billing_rate_exchange_currency_time ON billing_rate_exchange_rates(currency,fetched_at DESC)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS billing_rate_multiplier_history (id BIGSERIAL PRIMARY KEY,model_id VARCHAR(100) NOT NULL REFERENCES models(id) ON DELETE CASCADE,old_multiplier NUMERIC(14,6) NOT NULL,target_multiplier NUMERIC(14,6) NOT NULL,new_multiplier NUMERIC(14,6) NOT NULL,source VARCHAR(32) NOT NULL,details JSONB NOT NULL DEFAULT '{}'::jsonb,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  await pool.query("ALTER TABLE billing_rate_multiplier_history ALTER COLUMN source TYPE VARCHAR(120)");
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_billing_rate_history_model_time ON billing_rate_multiplier_history(model_id,created_at DESC)`);
}

module.exports = { ensureBillingRatesSchema };
