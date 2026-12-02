'use strict';

async function ensureQuotaCycleSchema(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS quota_cycle_dirty_attempts(attempt_id UUID PRIMARY KEY,account_id UUID NOT NULL,started_at TIMESTAMPTZ NOT NULL,ended_at TIMESTAMPTZ);
    CREATE INDEX IF NOT EXISTS idx_quota_dirty_attempts_account_start ON quota_cycle_dirty_attempts(account_id,started_at);
    DROP INDEX IF EXISTS idx_quota_dirty_attempts_account;
    CREATE TABLE IF NOT EXISTS quota_cycle_series (
      account_id UUID NOT NULL, kind TEXT NOT NULL, unit TEXT NOT NULL, window_key TEXT NOT NULL,
      dirty BOOLEAN NOT NULL DEFAULT FALSE, rebuild_required BOOLEAN NOT NULL DEFAULT FALSE, due_at TIMESTAMPTZ,
      last_reconcile_at TIMESTAMPTZ, last_observed_at TIMESTAMPTZ, PRIMARY KEY(account_id,kind,unit,window_key)
    );
    ALTER TABLE quota_cycle_series ADD COLUMN IF NOT EXISTS request_dirty BOOLEAN NOT NULL DEFAULT FALSE;
    CREATE INDEX IF NOT EXISTS idx_quota_series_dirty ON quota_cycle_series(account_id,kind,unit,window_key) WHERE dirty;
    CREATE INDEX IF NOT EXISTS idx_quota_series_clean_due ON quota_cycle_series(due_at) WHERE NOT dirty AND due_at IS NOT NULL;
    DROP INDEX IF EXISTS idx_quota_series_work;
    CREATE TABLE IF NOT EXISTS quota_cycle_samples (
      id UUID PRIMARY KEY, observation_id TEXT NOT NULL, account_id UUID NOT NULL, provider_id TEXT NOT NULL,
      kind TEXT NOT NULL, unit TEXT NOT NULL, window_key TEXT NOT NULL, observed_at TIMESTAMPTZ NOT NULL,
      received_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(), snapshot JSONB NOT NULL,
      UNIQUE(observation_id,account_id,kind,unit,window_key)
    );
    CREATE INDEX IF NOT EXISTS idx_quota_cycle_samples_latest
      ON quota_cycle_samples(account_id,kind,unit,window_key,observed_at,received_at DESC,id DESC);
    DROP INDEX IF EXISTS idx_quota_cycle_samples_series;
    CREATE TABLE IF NOT EXISTS quota_cycles (
      id UUID PRIMARY KEY, account_id UUID NOT NULL, provider_id TEXT NOT NULL, kind TEXT NOT NULL, unit TEXT NOT NULL,
      window_key TEXT NOT NULL, started_at TIMESTAMPTZ NOT NULL, ended_at TIMESTAMPTZ, resets_at TIMESTAMPTZ,
      start_percent NUMERIC, end_percent NUMERIC, state TEXT NOT NULL, inferred BOOLEAN NOT NULL,
      exhausted_at TIMESTAMPTZ, confirmed_at TIMESTAMPTZ, reconciliation_due_at TIMESTAMPTZ,
      version INTEGER NOT NULL DEFAULT 1, quality JSONB NOT NULL DEFAULT '{}', initial_snapshot JSONB NOT NULL, final_snapshot JSONB NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_quota_cycles_account_time ON quota_cycles(account_id,started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_quota_cycles_series_latest
      ON quota_cycles(account_id,kind,unit,window_key,started_at DESC) WHERE state!='invalidated';
    CREATE INDEX IF NOT EXISTS idx_quota_cycles_series_due
      ON quota_cycles(account_id,kind,unit,window_key,reconciliation_due_at)
      WHERE state='exhausted_pending_reconciliation' AND confirmed_at IS NULL AND reconciliation_due_at IS NOT NULL;
    CREATE TABLE IF NOT EXISTS quota_change_intervals (
      id UUID PRIMARY KEY, cycle_id UUID NOT NULL REFERENCES quota_cycles(id), sequence INTEGER NOT NULL,
      started_at TIMESTAMPTZ NOT NULL, ended_at TIMESTAMPTZ NOT NULL, event TEXT NOT NULL,
      before_snapshot JSONB NOT NULL, after_snapshot JSONB NOT NULL, observed_consumption NUMERIC,
      percent_change NUMERIC, version INTEGER NOT NULL, quality JSONB NOT NULL DEFAULT '{}', UNIQUE(cycle_id,sequence)
    );
    ALTER TABLE quota_change_intervals ADD COLUMN IF NOT EXISTS needs_link BOOLEAN NOT NULL DEFAULT TRUE;
    CREATE INDEX IF NOT EXISTS idx_quota_intervals_pending_link ON quota_change_intervals(cycle_id,sequence) WHERE needs_link;
    CREATE TABLE IF NOT EXISTS quota_interval_requests (
      interval_id UUID NOT NULL REFERENCES quota_change_intervals(id) ON DELETE CASCADE,
      attempt_id UUID NOT NULL, cycle_id UUID NOT NULL, relation TEXT NOT NULL CHECK(relation IN ('certain','candidate','pending')),
      snapshot JSONB NOT NULL, version INTEGER NOT NULL, PRIMARY KEY(interval_id,attempt_id)
    );
    CREATE INDEX IF NOT EXISTS idx_quota_interval_requests_cycle ON quota_interval_requests(cycle_id,attempt_id);
    CREATE INDEX IF NOT EXISTS idx_quota_interval_requests_overlap ON quota_interval_requests(cycle_id,((snapshot->>'started_at')),((snapshot->>'ended_at')));
    CREATE INDEX IF NOT EXISTS idx_quota_interval_requests_user ON quota_interval_requests((snapshot->>'user_id'),cycle_id);
    INSERT INTO quota_cycle_series(account_id,kind,unit,window_key,dirty,rebuild_required,last_observed_at)
      SELECT account_id,kind,unit,window_key,TRUE,TRUE,MAX(observed_at) FROM quota_cycle_samples GROUP BY account_id,kind,unit,window_key ON CONFLICT DO NOTHING;
    CREATE TABLE IF NOT EXISTS quota_cycle_reports (
      cycle_id UUID NOT NULL REFERENCES quota_cycles(id), version INTEGER NOT NULL, reason TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), report JSONB NOT NULL, PRIMARY KEY(cycle_id,version)
    );
  `);
  const attempts = await db.query("SELECT to_regclass('request_attempts') AS name");
  if (attempts.rows[0]?.name) {
    await db.query(`CREATE OR REPLACE FUNCTION quota_cycle_attempt_changed() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE a RECORD;
      BEGIN
        IF TG_TABLE_NAME='request_attempts' THEN a:=NEW;
        ELSE SELECT account_id,id,started_at,ended_at INTO a FROM request_attempts WHERE id=NEW.attempt_id; END IF;
        IF a.account_id IS NOT NULL THEN
          INSERT INTO quota_cycle_dirty_attempts(attempt_id,account_id,started_at,ended_at) VALUES(a.id,a.account_id,a.started_at,a.ended_at)
          ON CONFLICT(attempt_id) DO UPDATE SET ended_at=EXCLUDED.ended_at;
          UPDATE quota_cycle_series SET dirty=TRUE,request_dirty=TRUE WHERE account_id=a.account_id;
        END IF;
        RETURN NEW;
      END $$;
      DROP TRIGGER IF EXISTS quota_cycle_attempt_changed ON request_attempts;
      CREATE TRIGGER quota_cycle_attempt_changed AFTER INSERT OR UPDATE ON request_attempts FOR EACH ROW EXECUTE FUNCTION quota_cycle_attempt_changed();`);
    const samples = await db.query("SELECT to_regclass('request_quota_samples') AS name");
    if (samples.rows[0]?.name) await db.query(`DROP TRIGGER IF EXISTS quota_cycle_sample_changed ON request_quota_samples;
      CREATE TRIGGER quota_cycle_sample_changed AFTER INSERT OR UPDATE ON request_quota_samples FOR EACH ROW EXECUTE FUNCTION quota_cycle_attempt_changed();`);
  }
}

module.exports = { ensureQuotaCycleSchema };
