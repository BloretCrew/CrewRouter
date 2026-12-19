'use strict';

const { numericFields } = require('./quota-cycle-report');
const { prepareAttempt, attemptRelation } = require('./quota-cycle-preserved');
const { createRequestTableProbe, createRequestSampleReader } = require('./quota-cycle-read');

const snapshotFields = [
  'id', 'logical_request_id', 'user_id', 'team_id', 'api_key_id', 'project_id', 'session_id', 'source', 'platform',
  'model', 'requested_model', 'streaming', 'provider_id', 'account_id', 'started_at', 'ended_at', 'status',
  'error_class', 'usage_record_id', ...numericFields, 'usage_quality', 'capture_status',
  'model_id', 'model_series', 'model_alias', 'model_upstream_model_id', 'model_provider_name', 'model_provider_base_url',
  'model_icon_url', 'model_series_icon_url',
];
const metadataFields = [...snapshotFields, 'termination_quality'];
const metadataKeys = metadataFields.map(field => `'${field}'`).join(',');
const metadataProjection = `CASE WHEN jsonb_typeof(metadata)='object' THEN (
  SELECT jsonb_object_agg(entry.key,entry.value) FROM jsonb_each(metadata) entry WHERE entry.key IN (${metadataKeys})
) ELSE metadata END AS metadata`;
const json = value => typeof value === 'string' ? JSON.parse(value) : value || {};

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
function selectSavedAttempts(excludeLive = false) {
  return `SELECT DISTINCT ON(attempt_id) attempt_id AS saved_attempt_id,interval_id
    FROM quota_interval_requests AS request WHERE cycle_id=$1 AND (snapshot->>'started_at')::timestamptz < $3
      AND ((snapshot->>'ended_at') IS NULL OR (snapshot->>'ended_at')::timestamptz > $2)
      ${excludeLive ? 'AND NOT EXISTS(SELECT 1 FROM live WHERE live.id=request.attempt_id)' : ''}
    ORDER BY attempt_id,version DESC,interval_id`;
}
const savedSnapshotJoin = `JOIN quota_interval_requests detail
    ON detail.attempt_id=saved.saved_attempt_id AND detail.interval_id=saved.interval_id`;

function buildAttributionQuery({ has_attempts: hasAttempts, attempt_columns: attemptColumns, jsonb_metadata: jsonbMetadata }) {
  if (!hasAttempts) return `WITH saved AS (${selectSavedAttempts()})
    SELECT saved.saved_attempt_id,detail.snapshot AS saved_snapshot FROM saved ${savedSnapshotJoin}`;
  const liveFields = metadataFields.filter(field => attemptColumns.includes(field));
  if (attemptColumns.includes('metadata')) liveFields.push(jsonbMetadata ? metadataProjection : 'metadata');
  return `WITH live AS (
    SELECT ${liveFields.join(',')} FROM request_attempts WHERE account_id=$4 AND started_at < $3::timestamptz
      AND (ended_at IS NULL OR ended_at > $2::timestamptz)
  ), saved AS (${selectSavedAttempts(true)})
    SELECT NULL::uuid AS saved_attempt_id,NULL::jsonb AS saved_snapshot,live.* FROM live
    UNION ALL
    SELECT saved.saved_attempt_id,detail.snapshot,${liveFields.map(() => 'NULL').join(',')}
    FROM saved ${savedSnapshotJoin}`;
}

function createRequestAttribution(db) {
  const tables = createRequestTableProbe(db);
  let query;
  async function readAttempts(interval, cycle) {
    const { sql, hasAttempts } = await (query ??= tables().then(schema => ({
      sql: buildAttributionQuery(schema), hasAttempts: schema.has_attempts,
    })));
    const params = [cycle.id, interval.started_at, interval.ended_at];
    if (hasAttempts) params.push(cycle.account_id);
    return (await db.query(sql, params)).rows;
  }
  return () => {
    const readSamples = createRequestSampleReader(db, tables);
    return (interval, cycle, options) => linkRequests(db, interval, cycle, readAttempts, readSamples, options);
  };
}

async function linkRequests(db, interval, cycle, readAttempts, readSamples, { preserved = [], pendingAttemptIds } = {}) {
  const rows = await readAttempts(interval, cycle);
  const attempts = new Map();
  for (const attempt of preserved) attempts.set(attempt.attempt_id, attempt);
  const samples = await readSamples(rows.flatMap(row => row.id ? [row.id] : []));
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
    if (relation === 'pending') pendingAttemptIds?.add(attempt.attempt_id);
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
  ) UPDATE quota_change_intervals SET quality=$5::jsonb,needs_link=FALSE
    WHERE id=$1 AND (quality IS DISTINCT FROM $5::jsonb OR needs_link)`,
  [interval.id, cycle.id, cycle.version, JSON.stringify(links), JSON.stringify(quality)]);
}

module.exports = { createRequestAttribution };
