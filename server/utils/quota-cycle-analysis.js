'use strict';

const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const stats = require('./provider-quota-stats');
const { numericFields, summarize, captureCoverage, buildReport } = require('./quota-cycle-report');
const { transaction, requestFactsByCycle, readReportPublicationInputs, createRequestTableProbe, createRequestSampleReader } = require('./quota-cycle-read');
const { prepareAttempt, attemptRelation, createPreservedAttemptReader } = require('./quota-cycle-preserved');
const quotaCycleQueries = require('./quota-cycle-queries');
const { DEFAULTS } = require('./request-quota-config');

const snapshotFields = ['id', 'logical_request_id', 'user_id', 'team_id', 'api_key_id', 'project_id', 'session_id', 'source', 'platform', 'model', 'requested_model', 'streaming', 'provider_id', 'account_id', 'started_at', 'ended_at', 'status', 'error_class', 'usage_record_id', ...numericFields, 'usage_quality', 'capture_status', 'termination_quality'];
const uuid = value => {
  const hex = crypto.createHash('sha256').update(value).digest('hex').slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};
const iso = value => value == null ? null : new Date(value).toISOString();
const num = value => value == null || value === '' ? null : Number(value);
const json = value => typeof value === 'string' ? JSON.parse(value) : value || {};
function sampleSnapshot(item) {
  const result = {};
  for (const field of ['kind', 'unit', 'window_key', 'total', 'used', 'remaining', 'used_percent', 'resets_at']) {
    if (item[field] !== undefined) result[field] = item[field];
  }
  result.quality = {};
  for (const field of ['cached', 'source', 'precision', 'correction', 'unlimited', 'unknown_used', 'legacy', 'event']) {
    const value = item.quality?.[field];
    if (['string', 'number', 'boolean'].includes(typeof value) || value === null) result.quality[field] = value;
  }
  return result;
}
function percent(item) {
  if (item.kind === 'window') return num(item.used_percent);
  const total = num(item.total);
  if (!(total > 0) || item.quality?.unlimited) return null;
  if (item.used != null) return num(item.used) / total * 100;
  return item.remaining == null ? null : (total - num(item.remaining)) / total * 100;
}
function classify(previous, item) {
  if (!previous) return 'initial';
  if (item.quality?.correction) return 'correction';
  if (previous.resets_at && item.resets_at && new Date(item.resets_at) > new Date(previous.resets_at) && new Date(item.observed_at) >= new Date(previous.resets_at)) return 'reset';
  if (num(previous.total) !== num(item.total)) return 'adjustment';
  if (item.kind === 'window' && num(item.used_percent) < num(previous.used_percent)) return 'reset';
  if (item.kind === 'balance' && ((item.remaining != null && previous.remaining != null && num(item.remaining) > num(previous.remaining)) || (item.used != null && previous.used != null && num(item.used) < num(previous.used)))) return 'topup';
  const fields = item.kind === 'window' ? ['used_percent'] : ['used', 'remaining'];
  if (fields.some(key => item[key] != null && previous[key] != null && num(item[key]) !== num(previous[key]))) return 'consumption';
  return fields.every(key => item[key] == null || previous[key] == null) ? 'unknown' : 'unchanged';
}

async function ensureQuotaCycleSchema(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS quota_cycle_dirty_attempts(attempt_id UUID PRIMARY KEY,account_id UUID NOT NULL,started_at TIMESTAMPTZ NOT NULL,ended_at TIMESTAMPTZ);
    CREATE TABLE IF NOT EXISTS quota_cycle_series (
      account_id UUID NOT NULL, kind TEXT NOT NULL, unit TEXT NOT NULL, window_key TEXT NOT NULL,
      dirty BOOLEAN NOT NULL DEFAULT FALSE, rebuild_required BOOLEAN NOT NULL DEFAULT FALSE, due_at TIMESTAMPTZ,
      last_reconcile_at TIMESTAMPTZ, last_observed_at TIMESTAMPTZ, PRIMARY KEY(account_id,kind,unit,window_key)
    );
    ALTER TABLE quota_cycle_series ADD COLUMN IF NOT EXISTS request_dirty BOOLEAN NOT NULL DEFAULT FALSE;
    CREATE INDEX IF NOT EXISTS idx_quota_series_work ON quota_cycle_series(due_at) WHERE dirty OR due_at IS NOT NULL;
    CREATE TABLE IF NOT EXISTS quota_cycle_samples (
      id UUID PRIMARY KEY, observation_id TEXT NOT NULL, account_id UUID NOT NULL, provider_id TEXT NOT NULL,
      kind TEXT NOT NULL, unit TEXT NOT NULL, window_key TEXT NOT NULL, observed_at TIMESTAMPTZ NOT NULL,
      received_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(), snapshot JSONB NOT NULL,
      UNIQUE(observation_id,account_id,kind,unit,window_key)
    );
    CREATE INDEX IF NOT EXISTS idx_quota_cycle_samples_series ON quota_cycle_samples(account_id,kind,unit,window_key,observed_at);
    CREATE TABLE IF NOT EXISTS quota_cycles (
      id UUID PRIMARY KEY, account_id UUID NOT NULL, provider_id TEXT NOT NULL, kind TEXT NOT NULL, unit TEXT NOT NULL,
      window_key TEXT NOT NULL, started_at TIMESTAMPTZ NOT NULL, ended_at TIMESTAMPTZ, resets_at TIMESTAMPTZ,
      start_percent NUMERIC, end_percent NUMERIC, state TEXT NOT NULL, inferred BOOLEAN NOT NULL,
      exhausted_at TIMESTAMPTZ, confirmed_at TIMESTAMPTZ, reconciliation_due_at TIMESTAMPTZ,
      version INTEGER NOT NULL DEFAULT 1, quality JSONB NOT NULL DEFAULT '{}', initial_snapshot JSONB NOT NULL, final_snapshot JSONB NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_quota_cycles_account_time ON quota_cycles(account_id,started_at DESC);
    CREATE TABLE IF NOT EXISTS quota_change_intervals (
      id UUID PRIMARY KEY, cycle_id UUID NOT NULL REFERENCES quota_cycles(id), sequence INTEGER NOT NULL,
      started_at TIMESTAMPTZ NOT NULL, ended_at TIMESTAMPTZ NOT NULL, event TEXT NOT NULL,
      before_snapshot JSONB NOT NULL, after_snapshot JSONB NOT NULL, observed_consumption NUMERIC,
      percent_change NUMERIC, version INTEGER NOT NULL, quality JSONB NOT NULL DEFAULT '{}', UNIQUE(cycle_id,sequence)
    );
    ALTER TABLE quota_change_intervals ADD COLUMN IF NOT EXISTS needs_link BOOLEAN NOT NULL DEFAULT TRUE;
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
  const attempts=await db.query("SELECT to_regclass('request_attempts') AS name");
  if (attempts.rows[0]?.name) {
    await db.query(`CREATE TABLE IF NOT EXISTS quota_cycle_dirty_attempts(attempt_id UUID PRIMARY KEY,account_id UUID NOT NULL,started_at TIMESTAMPTZ NOT NULL,ended_at TIMESTAMPTZ);
      CREATE INDEX IF NOT EXISTS idx_quota_dirty_attempts_account ON quota_cycle_dirty_attempts(account_id);
      CREATE OR REPLACE FUNCTION quota_cycle_attempt_changed() RETURNS trigger LANGUAGE plpgsql AS $$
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
    const samples=await db.query("SELECT to_regclass('request_quota_samples') AS name");
    if (samples.rows[0]?.name) await db.query(`DROP TRIGGER IF EXISTS quota_cycle_sample_changed ON request_quota_samples;
      CREATE TRIGGER quota_cycle_sample_changed AFTER INSERT OR UPDATE ON request_quota_samples FOR EACH ROW EXECUTE FUNCTION quota_cycle_attempt_changed();`);
  }
}

function safeSnapshot(row) {
  const result = {};
  const metadata = json(row.metadata);
  for (const field of snapshotFields) {
    const value = row[field] ?? metadata[field];
    if (value !== undefined) result[field] = value;
  }
  const termination = json(row.termination_quality ?? metadata.termination_quality);
  result.termination_quality = {};
  for (const field of ['interrupted', 'end_time_inferred']) {
    if (typeof termination[field] === 'boolean') result.termination_quality[field] = termination[field];
  }
  for (const field of ['basis', 'end_time_basis']) {
    if (['started_at_only', 'last_owner_heartbeat', 'observed_terminal', 'actual'].includes(termination[field])) result.termination_quality[field] = termination[field];
  }
  return result;
}
async function linkRequests(db, interval, cycle, version, reader, { preserved = [], clearPending = false } = {}) {
  const { has_attempts: hasAttempts } = await reader.tables();
  const saved = `SELECT DISTINCT ON(attempt_id) attempt_id AS saved_attempt_id,interval_id
    FROM quota_interval_requests WHERE cycle_id=$1 AND (snapshot->>'started_at')::timestamptz < $3
      AND ((snapshot->>'ended_at') IS NULL OR (snapshot->>'ended_at')::timestamptz > $2)
    ORDER BY attempt_id,version DESC,interval_id`;
  const savedSnapshotJoin = `JOIN quota_interval_requests detail
    ON detail.attempt_id=saved.saved_attempt_id AND detail.interval_id=saved.interval_id`;
  const params = [cycle.id, interval.started_at, interval.ended_at];
  const { rows } = hasAttempts ? await db.query(`WITH saved AS (${saved}), live AS (
    SELECT * FROM request_attempts WHERE account_id=$4 AND started_at < $3::timestamptz
      AND (ended_at IS NULL OR ended_at > $2::timestamptz)
  ) SELECT saved.saved_attempt_id,detail.snapshot AS saved_snapshot,live.*
    FROM saved FULL JOIN live ON saved.saved_attempt_id=live.id
    LEFT ${savedSnapshotJoin} AND live.id IS NULL`, [...params, cycle.account_id]) :
    await db.query(`WITH saved AS (${saved})
      SELECT saved.saved_attempt_id,detail.snapshot AS saved_snapshot FROM saved ${savedSnapshotJoin}`, params);
  const attempts = new Map();
  for (const attempt of preserved) attempts.set(attempt.attempt_id, attempt);
  const samples = await reader.samples(rows.filter(row => row.id).map(row => row.id));
  for (const row of rows) {
    if (row.id) {
      const snapshot = safeSnapshot(row);
      snapshot.quota_samples = samples.get(row.id) ?? [];
      attempts.set(row.id, prepareAttempt(row.id, snapshot));
    } else {
      attempts.set(row.saved_attempt_id, prepareAttempt(row.saved_attempt_id, row.saved_snapshot));
    }
  }
  const links = [];
  const counts = { certain: 0, candidate: 0, pending: 0 };
  const intervalStart = new Date(interval.started_at).getTime();
  const intervalEnd = new Date(interval.ended_at).getTime();
  for (const attempt of attempts.values()) {
    const relation = attemptRelation(attempt, intervalStart, intervalEnd);
    if (!relation) continue;
    counts[relation]++;
    links.push({ attempt_id: attempt.attempt_id, relation, snapshot: attempt.snapshot });
  }
  const quality = { ...counts, unexplained_change: !links.length && interval.event === 'consumption', attribution: 'observed_interval_not_request_cost' };
  await db.query(`WITH links AS (
    SELECT * FROM jsonb_to_recordset($4::jsonb) AS link(attempt_id uuid, relation text, snapshot jsonb)
  ), removed AS (
    DELETE FROM quota_interval_requests existing WHERE existing.interval_id=$1
      AND NOT EXISTS(SELECT 1 FROM links WHERE links.attempt_id=existing.attempt_id)
  ), saved AS (
    INSERT INTO quota_interval_requests AS existing(interval_id,attempt_id,cycle_id,relation,snapshot,version)
    SELECT $1,attempt_id,$2,relation,snapshot,$3 FROM links
    ON CONFLICT(interval_id,attempt_id) DO UPDATE SET relation=EXCLUDED.relation,snapshot=EXCLUDED.snapshot,version=EXCLUDED.version
    WHERE (existing.relation,existing.snapshot,existing.version) IS DISTINCT FROM (EXCLUDED.relation,EXCLUDED.snapshot,EXCLUDED.version)
  ) UPDATE quota_change_intervals SET quality=$5::jsonb,needs_link=needs_link AND NOT $6::boolean
    WHERE id=$1 AND (quality IS DISTINCT FROM $5::jsonb OR (needs_link AND $6::boolean))`,
  [interval.id, cycle.id, version, JSON.stringify(links), JSON.stringify(quality), clearPending]);
}
const MAX_REPORT_VERSIONS = 10;
const RECONCILE_REPORT_BATCH_SIZE = 8;

function* reportBatches(cycles) {
  for (let offset = 0; offset < cycles.length; offset += RECONCILE_REPORT_BATCH_SIZE) {
    yield cycles.slice(offset, offset + RECONCILE_REPORT_BATCH_SIZE);
  }
}

function preparePublication(cycle, reason, facts, coverage, { quota, previousVersion, previousReport }) {
  const payload = buildReport(cycle, quota, facts, { coverage });
  let report = payload;
  if (previousReport) {
    const comparable = value => { const copy = JSON.parse(JSON.stringify(value)); delete copy.cycle.version;
      for (const interval of copy.audit?.intervals || []) { delete interval.version; delete interval.needs_link; }
      return copy; };
    if (isDeepStrictEqual(comparable(previousReport), comparable(payload))) {
      cycle.version = previousReport.cycle.version;
      report = null;
    }
  }
  const { id, state, confirmed_at, quality, version } = cycle;
  return { id, state, confirmed_at, quality, version, reason, report,
    cutoff: report ? Math.max(version, previousVersion ?? 0) - MAX_REPORT_VERSIONS : null };
}

async function publishReports(db, publications) {
  await db.query(`WITH publications AS (
    SELECT * FROM jsonb_to_recordset($1::jsonb) AS item(id uuid,state text,confirmed_at timestamptz,
      quality jsonb,version integer,reason text,report jsonb,cutoff integer)
  ), synced_intervals AS (
    UPDATE quota_change_intervals target SET version=item.version FROM publications item
    WHERE target.cycle_id=item.id AND item.report IS NULL AND target.version<>item.version
  ), synced_requests AS (
    UPDATE quota_interval_requests target SET version=item.version FROM publications item
    WHERE target.cycle_id=item.id AND item.report IS NULL AND target.version<>item.version
  ), updated AS (
    UPDATE quota_cycles target SET state=item.state,confirmed_at=item.confirmed_at,quality=item.quality,version=item.version
    FROM publications item WHERE target.id=item.id AND (item.report IS NOT NULL OR
      (target.state,target.confirmed_at,target.quality,target.version) IS DISTINCT FROM (item.state,item.confirmed_at,item.quality,item.version))
    RETURNING target.id,target.version
  ), saved AS (
    INSERT INTO quota_cycle_reports(cycle_id,version,reason,report)
    SELECT updated.id,updated.version,item.reason,item.report FROM updated JOIN publications item USING (id)
    WHERE updated.version>item.cutoff ON CONFLICT DO NOTHING
  ) DELETE FROM quota_cycle_reports target USING publications item
    WHERE target.cycle_id=item.id AND target.version<=item.cutoff`, [JSON.stringify(publications)]);
}

async function saveChangeInterval(db, cycle, sequence, baseline, item, event, kind, { rewrite = false, progress } = {}) {
  const id = uuid(`${cycle.id}:${sequence}`);
  const writeInterval = `INSERT INTO quota_change_intervals AS current
    (id,cycle_id,sequence,started_at,ended_at,event,before_snapshot,after_snapshot,version,observed_consumption,percent_change)
    VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,
      CASE WHEN $6='consumption' AND $10='balance' THEN COALESCE(($8::jsonb->>'used')::numeric-($7::jsonb->>'used')::numeric,($7::jsonb->>'remaining')::numeric-($8::jsonb->>'remaining')::numeric) END,
      CASE WHEN $6='consumption' AND $10='window' THEN ($8::jsonb->>'used_percent')::numeric-($7::jsonb->>'used_percent')::numeric END)
    ON CONFLICT(id) DO UPDATE SET ended_at=EXCLUDED.ended_at,event=EXCLUDED.event,after_snapshot=EXCLUDED.after_snapshot,
      observed_consumption=EXCLUDED.observed_consumption,percent_change=EXCLUDED.percent_change,
      started_at=CASE WHEN $11 THEN EXCLUDED.started_at ELSE current.started_at END,
      before_snapshot=CASE WHEN $11 THEN EXCLUDED.before_snapshot ELSE current.before_snapshot END,
      version=CASE WHEN $11 THEN EXCLUDED.version ELSE current.version END,
      needs_link=NOT $11 OR current.needs_link`;
  const params = [id, cycle.id, sequence, baseline.observed_at, item.observed_at, event,
    JSON.stringify(baseline), JSON.stringify(item), cycle.version, kind, rewrite];
  if (progress) {
    await db.query(`WITH saved_interval AS (${writeInterval})
      UPDATE quota_cycles SET final_snapshot=$8::jsonb,end_percent=$12,resets_at=COALESCE($13,resets_at),quality=$14::jsonb,
        exhausted_at=CASE WHEN confirmed_at IS NULL THEN COALESCE(exhausted_at,$15) ELSE exhausted_at END,
        reconciliation_due_at=CASE WHEN confirmed_at IS NULL THEN COALESCE(reconciliation_due_at,$16) ELSE reconciliation_due_at END,
        state=CASE WHEN confirmed_at IS NULL AND $15::timestamptz IS NOT NULL THEN 'exhausted_pending_reconciliation' ELSE state END WHERE id=$2`,
    [...params, progress.usedPercent, item.resets_at, JSON.stringify(progress.quality), progress.exhaustedAt, progress.due]);
  } else {
    await db.query(writeInterval, params);
  }
  return { id, started_at: baseline.observed_at, ended_at: item.observed_at, event };
}

async function rebuild(db, accountId, kind, unit, windowKey, reader, options) {
  const { rows: samples } = await db.query(`WITH latest_samples AS (
    SELECT DISTINCT ON(observed_at) id,observed_at FROM quota_cycle_samples
    WHERE account_id=$1 AND kind=$2 AND unit=$3 AND window_key=$4
    ORDER BY observed_at,received_at DESC,id DESC
  ) SELECT sample.id,sample.observation_id,sample.provider_id,latest_samples.observed_at,sample.snapshot
    FROM latest_samples JOIN quota_cycle_samples sample USING (id)
    ORDER BY latest_samples.observed_at`, [accountId, kind, unit, windowKey]);
  const old = await db.query('SELECT * FROM quota_cycles WHERE account_id=$1 AND kind=$2 AND unit=$3 AND window_key=$4 FOR UPDATE', [accountId, kind, unit, windowKey]);
  const prior = new Map(old.rows.map(row => [row.id, row]));
  const preserved = await db.query(`WITH preserved_keys AS (
    SELECT DISTINCT ON(r.attempt_id) r.attempt_id,r.interval_id
    FROM quota_interval_requests r JOIN quota_cycles c ON c.id=r.cycle_id
    WHERE c.account_id=$1 AND c.kind=$2 AND c.unit=$3 AND c.window_key=$4
    ORDER BY r.attempt_id,c.started_at DESC,r.version DESC,r.interval_id
  ) SELECT preserved_keys.attempt_id,detail.snapshot FROM preserved_keys
    JOIN quota_interval_requests detail USING (interval_id,attempt_id)
    ORDER BY preserved_keys.attempt_id`, [accountId, kind, unit, windowKey]);
  const preservedForInterval = createPreservedAttemptReader(preserved.rows);
  let cycle, previous, baseline, sequence = 0;
  const activeIds = new Set();
  const now = options.now ? new Date(options.now) : new Date();
  const wait = options.reconciliationSeconds ?? DEFAULTS.reconciliation_seconds;
  if (!Number.isFinite(wait) || wait < 0) throw stats.invalid('无效的对账等待期');
  async function saveCycle() {
    if (!cycle) return;
    cycle.final_snapshot = previous;
    cycle.end_percent = percent(previous);
    const pending = await db.query(`WITH removed AS (
      DELETE FROM quota_change_intervals WHERE cycle_id=$1 AND sequence>$2
    ) SELECT COUNT(DISTINCT requests.attempt_id)::int AS count FROM quota_change_intervals intervals
      JOIN quota_interval_requests requests ON requests.interval_id=intervals.id
      WHERE intervals.cycle_id=$1 AND intervals.sequence<=$2 AND requests.relation='pending'`, [cycle.id, sequence]);
    cycle.quality.pending_requests = pending.rows[0].count;
    if (cycle.exhausted_at && ['active', 'partial', 'exhausted_pending_reconciliation', 'complete'].includes(cycle.state)) {
      cycle.reconciliation_due_at = new Date(new Date(cycle.exhausted_at).getTime() + wait * 1000).toISOString();
      const ready = now >= new Date(cycle.reconciliation_due_at);
      cycle.state = ready ? cycle.start_percent === 0 && !cycle.quality.gap && !cycle.quality.correction && !cycle.quality.pending_requests ? 'complete' : 'partial' : 'exhausted_pending_reconciliation';
      if (ready) cycle.confirmed_at = prior.get(cycle.id)?.confirmed_at || now.toISOString();
    }
    await db.query(`UPDATE quota_cycles SET ended_at=$2,end_percent=$3,state=$4,exhausted_at=$5,confirmed_at=$6,
      reconciliation_due_at=$7,final_snapshot=$8::jsonb,quality=$9::jsonb WHERE id=$1`,
    [cycle.id, cycle.ended_at, cycle.end_percent, cycle.state, cycle.exhausted_at, cycle.confirmed_at, cycle.reconciliation_due_at, JSON.stringify(previous), JSON.stringify(cycle.quality)]);
    // Reports are published after request facts and coverage reconcile.
  }
  async function interval(item, event) {
    sequence++;
    const saved = await saveChangeInterval(db, cycle, sequence, baseline, item, event, kind, { rewrite: true });
    await linkRequests(db, saved, cycle, cycle.version, reader, { preserved: preservedForInterval(saved), clearPending: true });
    baseline = item;
  }
  for (const sample of samples) {
    const item = { ...sample.snapshot, sample_id: sample.id, observation_id: sample.observation_id, observed_at: iso(sample.observed_at), quality: json(sample.snapshot.quality) };
    const event = classify(previous, item);
    if (cycle && ['reset', 'adjustment', 'topup'].includes(event)) {
      await interval(item, event);
      cycle.ended_at = item.observed_at;
      cycle.state = event === 'reset' ? cycle.exhausted_at ? cycle.state : 'reset_before_exhaustion' : 'adjusted';
      await saveCycle(); cycle = null;
    }
    if (!cycle) {
      const id = uuid(`${accountId}:${kind}:${unit}:${windowKey}:${sample.id}`), oldCycle = prior.get(id);
      cycle = { id, account_id: accountId, provider_id: sample.provider_id, kind, unit, window_key: windowKey,
        started_at: item.observed_at, ended_at: null, resets_at: item.resets_at, start_percent: percent(item), end_percent: percent(item),
        state: percent(item) === 0 ? 'active' : 'partial', inferred: !item.resets_at, exhausted_at: null, confirmed_at: null, reconciliation_due_at: null,
        version: (oldCycle?.version || 0) + 1, quality: { initial_gap: percent(item) !== 0 }, initial_snapshot: item, final_snapshot: item };
      sequence = 0; baseline = item; activeIds.add(id);
      await db.query(`INSERT INTO quota_cycles(id,account_id,provider_id,kind,unit,window_key,started_at,resets_at,start_percent,end_percent,state,inferred,version,initial_snapshot,final_snapshot)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$10,$11,$12,$13::jsonb,$13::jsonb)
        ON CONFLICT(id) DO UPDATE SET version=EXCLUDED.version,initial_snapshot=EXCLUDED.initial_snapshot,start_percent=EXCLUDED.start_percent`,
      [id, accountId, sample.provider_id, kind, unit, windowKey, item.observed_at, item.resets_at, cycle.start_percent, cycle.state, cycle.inferred, cycle.version, JSON.stringify(item)]);
    } else if (event !== 'unchanged') await interval(item, event);
    if (previous && new Date(item.observed_at) - new Date(previous.observed_at) > (options.gapSeconds ?? 86400) * 1000) cycle.quality.gap = true;
    if (item.quality?.correction) cycle.quality.correction = true;
    cycle.quality.samples = (cycle.quality.samples || 0) + 1;
    if (item.quality?.cached) cycle.quality.cached_samples = (cycle.quality.cached_samples || 0) + 1;
    if (percent(item) >= 100 && percent(item) !== null && !cycle.exhausted_at) cycle.exhausted_at = item.observed_at;
    previous = item;
  }
  if (cycle) {
    if (baseline.observed_at !== previous.observed_at) await interval(previous, 'unchanged');
    await saveCycle();
  }
  for (const batch of reportBatches(old.rows.filter(stale => !activeIds.has(stale.id)))) {
    const cycleIds = batch.map(stale => stale.id);
    const factsByCycle = await requestFactsByCycle(db, cycleIds);
    const inputsByCycle = await readReportPublicationInputs(db, cycleIds);
    const publications = batch.map(stale => {
      stale.state = 'invalidated';
      stale.version++;
      return preparePublication(stale, 'reconciliation_invalidated', factsByCycle.get(stale.id) ?? [],
        undefined, inputsByCycle.get(stale.id));
    });
    await publishReports(db, publications);
  }
  return [...activeIds];
}
async function markSeriesDirty(db, accountId) {
  if (!accountId) return;
  const installed = await db.query("SELECT to_regclass('quota_cycle_series') AS name");
  if (!installed.rows[0]?.name) return;
  await db.query('UPDATE quota_cycle_series SET dirty=TRUE,request_dirty=TRUE WHERE account_id=$1', [accountId]);
}
async function incremental(db, series, sample, options, partialObservation) {
  const { rows: [cycle] } = await db.query(`WITH latest AS (
    SELECT id,final_snapshot,version,quality FROM quota_cycles WHERE account_id=$1 AND kind=$2 AND unit=$3 AND window_key=$4
      AND state!='invalidated' ORDER BY started_at DESC LIMIT 1 FOR UPDATE
  ) SELECT latest.*,last_interval.sequence AS last_sequence,last_interval.event AS last_event,last_interval.before_snapshot AS last_baseline
    FROM latest LEFT JOIN LATERAL (
      SELECT sequence,event,before_snapshot FROM quota_change_intervals WHERE cycle_id=latest.id ORDER BY sequence DESC LIMIT 1
    ) last_interval ON TRUE`, series);
  const item = { ...sample.snapshot, sample_id: sample.id, observation_id: sample.observation_id, observed_at: iso(sample.observed_at) };
  const previous = cycle?.final_snapshot;
  const usedPercent = percent(item);
  const exhaustedAt = usedPercent !== null && usedPercent >= 100 ? item.observed_at : null;
  const due = exhaustedAt && new Date(new Date(exhaustedAt).getTime() + (options.reconciliationSeconds ?? DEFAULTS.reconciliation_seconds) * 1000);
  const partialQuality = partialObservation ? { gap: true, partial_observation: true } : {};
  const event = classify(previous, item);
  const boundary = ['reset','topup','adjustment'].includes(event);
  if (!cycle || boundary) {
    const id = uuid(`${series.join(':')}:${sample.id}`);
    const state = exhaustedAt ? 'exhausted_pending_reconciliation' : usedPercent === 0 ? 'active' : 'partial';
    const sequence = (cycle?.last_sequence ?? 0) + 1;
    await db.query(`WITH closed AS (
      UPDATE quota_cycles SET ended_at=$7,state=CASE WHEN exhausted_at IS NOT NULL AND $16='reset' THEN state
        WHEN $16='reset' THEN 'reset_before_exhaustion' ELSE 'adjusted' END WHERE id=$17 RETURNING id,version
    ), boundary_interval AS (
      INSERT INTO quota_change_intervals(id,cycle_id,sequence,started_at,ended_at,event,before_snapshot,after_snapshot,version)
      SELECT $18,id,$19,$20,$7,$16,$21::jsonb,$12::jsonb,version FROM closed
    ) INSERT INTO quota_cycles(id,account_id,provider_id,kind,unit,window_key,started_at,resets_at,start_percent,end_percent,state,inferred,initial_snapshot,final_snapshot,quality,version,exhausted_at,reconciliation_due_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$10,$11,$12::jsonb,$12::jsonb,$13::jsonb,0,$14,$15)`,
    [id,series[0],sample.provider_id,series[1],series[2],series[3],item.observed_at,item.resets_at,usedPercent,state,!item.resets_at,
      JSON.stringify(item),JSON.stringify({samples:1,initial_gap:usedPercent!==0,...partialQuality}),exhaustedAt,due,
      event,cycle?.id ?? null,cycle ? uuid(`${cycle.id}:${sequence}`) : null,sequence,previous?.observed_at ?? null,previous ? JSON.stringify(previous) : null]);
    return id;
  }
  const extend = cycle.last_event === 'unchanged';
  const sequence = extend ? cycle.last_sequence : (cycle.last_sequence ?? 0) + 1;
  const baseline = extend ? cycle.last_baseline : previous;
  const quality = { ...cycle.quality,samples:(cycle.quality.samples||0)+1,...partialQuality };
  if (item.resets_at && new Date(item.observed_at)>=new Date(item.resets_at)) { quality.stale_window_boundary=true; quality.gap=true; }
  if (item.quality?.cached) { quality.cached_samples=(quality.cached_samples||0)+1; quality.gap=true; }
  if (new Date(item.observed_at)-new Date(previous.observed_at)>(options.gapSeconds??86400)*1000) quality.gap=true;
  await saveChangeInterval(db, cycle, sequence, baseline, item, classify(baseline, item), series[1], {
    progress: { usedPercent, quality, exhaustedAt, due },
  });
  return cycle.id;
}
async function lockObservationSeries(db, series) {
  const select = `SELECT rebuild_required,last_observed_at FROM quota_cycle_series
    WHERE account_id=$1 AND kind=$2 AND unit=$3 AND window_key=$4 FOR UPDATE`;
  const existing = await db.query(select, series);
  if (existing.rows.length) return existing.rows[0];
  const created = await db.query(`INSERT INTO quota_cycle_series(account_id,kind,unit,window_key)
    VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING rebuild_required,last_observed_at`, series);
  return created.rows[0] ?? (await db.query(select, series)).rows[0];
}

async function processObservation(db, observation, items = observation.items || [], options = {}) {
  const accountId = observation.account_id || observation.accountId;
  const providerId = observation.provider_id || observation.providerId;
  const observedAt = iso(observation.observed_at || observation.observedAt);
  const observationId = observation.id || observation.observationId || observation.observation_id || uuid(JSON.stringify([accountId,providerId,observedAt,items]));
  if (!accountId || !providerId) throw stats.invalid('样本缺少账户或供应商身份');
  if (observation.status==='failed') {
    await db.query(`UPDATE quota_cycles SET quality=quality||'{"gap":true,"failed_observation":true}'::jsonb WHERE account_id=$1 AND ended_at IS NULL`,[accountId]);
    await markSeriesDirty(db,accountId); return {cycles:[],skipped:true};
  }
  return transaction(db,async client=>{
    const cycles=[];
    for (const item of [...items].sort((a,b)=>JSON.stringify([a.kind,a.unit,a.window_key]).localeCompare(JSON.stringify([b.kind,b.unit,b.window_key])))) {
      if (!['balance','window'].includes(item.kind)) continue;
      const series=[accountId,item.kind,item.unit,item.window_key||''];
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[JSON.stringify(series)]);
      const state = await lockObservationSeries(client, series);
      const saved=await client.query(`INSERT INTO quota_cycle_samples(id,observation_id,account_id,provider_id,kind,unit,window_key,observed_at,snapshot)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb) ON CONFLICT DO NOTHING RETURNING *`,
      [uuid(`${observationId}:${JSON.stringify(series)}`),String(observationId),accountId,providerId,item.kind,item.unit,item.window_key||'',observedAt,JSON.stringify(sampleSnapshot(item))]);
      if (!saved.rowCount) continue;
      const backfill=state.rebuild_required || item.quality?.correction || (state.last_observed_at && new Date(observedAt)<=new Date(state.last_observed_at));
      if (!backfill) {
        cycles.push(await incremental(client, series, saved.rows[0], options, observation.status === 'partial'));
      }
      await client.query(`UPDATE quota_cycle_series SET dirty=TRUE,rebuild_required=rebuild_required OR $5,
        last_observed_at=GREATEST(last_observed_at,$6::timestamptz) WHERE account_id=$1 AND kind=$2 AND unit=$3 AND window_key=$4`,[...series,!!backfill,observedAt]);
    }
    return {cycles:[...new Set(cycles)],reports_pending:true};
  });
}
async function reconcileCycles(db, options = {}) {
  return transaction(db,async client=>{
    const now=options.now?new Date(options.now):new Date();
    const { rows: work } = await client.query(`SELECT account_id,kind,unit,window_key FROM quota_cycle_series
      WHERE dirty OR due_at <= $1 ORDER BY account_id,kind,unit,window_key`, [now]);
    const requestTables = createRequestTableProbe(client);
    let count=0;
    for (const { account_id: accountId, kind, unit, window_key: windowKey } of work) {
      const series = [accountId, kind, unit, windowKey];
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[JSON.stringify(series)]);
      const { rows: [state] } = await client.query(`SELECT dirty,due_at,request_dirty,rebuild_required,CASE WHEN request_dirty THEN EXISTS(
        SELECT 1 FROM quota_cycle_dirty_attempts WHERE account_id=$1
      ) ELSE FALSE END AS has_dirty_attempts
        FROM quota_cycle_series WHERE account_id=$1 AND kind=$2 AND unit=$3 AND window_key=$4 FOR UPDATE`, series);
      if (!state || (!state.dirty && (!state.due_at || new Date(state.due_at) > now))) continue;
      const reader = { tables: requestTables, samples: createRequestSampleReader(client, requestTables) };
      const rebuiltIds = state.rebuild_required ? await rebuild(client, ...series, reader, options) : [];
      const cycles=await client.query(`SELECT * FROM quota_cycles c WHERE account_id=$1 AND kind=$2 AND unit=$3 AND window_key=$4 AND state!='invalidated'
        AND (c.id=ANY($6::uuid[]) OR ended_at IS NULL OR state='exhausted_pending_reconciliation' OR EXISTS(SELECT 1 FROM quota_change_intervals i WHERE i.cycle_id=c.id AND i.needs_link)
        OR ($5 AND (NOT $7 OR EXISTS(SELECT 1 FROM quota_cycle_dirty_attempts d
          WHERE d.account_id=$1 AND d.started_at<=COALESCE(c.ended_at,'infinity'::timestamptz) AND (d.ended_at IS NULL OR d.ended_at>c.started_at)))))`,
      [...series,state.request_dirty,rebuiltIds,state.has_dirty_attempts]);
      const rebuiltCycles = new Set(rebuiltIds);
      const pendingCycleIds = cycles.rows.filter(cycle => !rebuiltCycles.has(cycle.id)).map(cycle => cycle.id);
      const intervalsByCycle = new Map();
      if (pendingCycleIds.length) {
        const { rows: intervals } = await client.query(`SELECT id,cycle_id,started_at,ended_at,event
          FROM quota_change_intervals i WHERE cycle_id=ANY($1::uuid[]) AND (needs_link OR ($2 AND (
            NOT $4 OR EXISTS(SELECT 1 FROM quota_cycle_dirty_attempts d
              WHERE d.account_id=$3 AND d.started_at<i.ended_at AND (d.ended_at IS NULL OR d.ended_at>i.started_at)))))
          ORDER BY cycle_id,sequence`, [pendingCycleIds, state.request_dirty, accountId, state.has_dirty_attempts]);
        for (const interval of intervals) {
          if (!intervalsByCycle.has(interval.cycle_id)) intervalsByCycle.set(interval.cycle_id, []);
          intervalsByCycle.get(interval.cycle_id).push(interval);
        }
      }
      for (const batch of reportBatches(cycles.rows)) {
        for (const cycle of batch) {
          for (const interval of intervalsByCycle.get(cycle.id) ?? []) {
            await linkRequests(client, interval, cycle, cycle.version, reader, { clearPending: true });
          }
        }
        const cycleIds = batch.map(cycle => cycle.id);
        const factsByCycle = await requestFactsByCycle(client, cycleIds);
        const inputsByCycle = await readReportPublicationInputs(client, cycleIds);
        const publications = [];
        for (const cycle of batch) {
          const facts = factsByCycle.get(cycle.id) ?? [];
          const coverage = captureCoverage(facts);
          cycle.quality={...cycle.quality,capture:coverage};
          if (cycle.exhausted_at && cycle.reconciliation_due_at && now>=new Date(cycle.reconciliation_due_at) && !['adjusted','reset_before_exhaustion'].includes(cycle.state)) {
            cycle.quality.pending_requests=facts.filter(fact=>fact.relation==='pending').length;
            cycle.state=num(cycle.start_percent)===0 && cycle.end_percent>=100 && !cycle.quality.gap && !cycle.quality.correction && !coverage.gap && !cycle.quality.pending_requests?'complete':'partial';
            cycle.confirmed_at=cycle.confirmed_at||now.toISOString();
          }
          cycle.version++;
          publications.push(preparePublication(cycle, state.rebuild_required ? 'backfill' : 'reconciliation', facts, coverage, inputsByCycle.get(cycle.id)));
        }
        await publishReports(client, publications);
      }
      await client.query(`UPDATE quota_cycle_series SET dirty=FALSE,request_dirty=FALSE,rebuild_required=FALSE,last_reconcile_at=$5,
        due_at=(SELECT MIN(reconciliation_due_at) FROM quota_cycles WHERE account_id=$1 AND kind=$2 AND unit=$3 AND window_key=$4 AND confirmed_at IS NULL AND state='exhausted_pending_reconciliation')
        WHERE account_id=$1 AND kind=$2 AND unit=$3 AND window_key=$4`,[...series,now]);
      count++;
    }
    if (work.length) {
      const accountIds = [...new Set(work.map(row => row.account_id))];
      await client.query(`DELETE FROM quota_cycle_dirty_attempts d WHERE d.account_id=ANY($1::uuid[])
        AND NOT EXISTS(SELECT 1 FROM quota_cycle_series s WHERE s.account_id=d.account_id AND s.dirty)`, [accountIds]);
    }
    return {reconciled:count};
  });
}

module.exports = { ensureQuotaCycleSchema, processObservation, reconcileCycles, markSeriesDirty, markAccountDirty: markSeriesDirty,
  percent, classify, summarize, ...quotaCycleQueries };
