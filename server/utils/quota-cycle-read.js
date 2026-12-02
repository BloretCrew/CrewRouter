'use strict';

const { FACT_FILTERS, SUMMARY_SNAPSHOT_FIELDS, REPORT_SNAPSHOT_FIELDS, numericFields, filterFacts } = require('./quota-cycle-report');

const CSV_FIELDS = ['attempt_id', 'relation', 'user_id', 'team_id', 'model', 'project_id', 'source', 'api_key_id', 'session_id', 'status', ...numericFields];
function projectSnapshot(snapshot, keys) {
  const fields = [...new Set([...keys, ...Object.values(FACT_FILTERS)])];
  return `COALESCE((SELECT jsonb_object_agg(field.key,${snapshot}->field.key)
    FROM unnest(ARRAY[${fields.map(key => `'${key}'`).join(',')}]::text[]) field(key)
    WHERE ${snapshot}->field.key IS NOT NULL), '{}'::jsonb)`;
}

const CSV_SNAPSHOT = projectSnapshot('detail.snapshot', CSV_FIELDS.slice(2));
const INTERVAL_SUMMARY_SNAPSHOT = projectSnapshot('request.snapshot', SUMMARY_SNAPSHOT_FIELDS);
const REPORT_SNAPSHOT = `${projectSnapshot('detail.snapshot', REPORT_SNAPSHOT_FIELDS)} || jsonb_build_object('quota_samples',
  CASE WHEN jsonb_typeof(detail.snapshot->'quota_samples')='array' THEN (
    SELECT jsonb_agg(jsonb_build_object('phase',sample->'phase','reused',sample->'reused',
      'quality',jsonb_build_object('status',sample#>'{quality,status}','cached',sample#>'{quality,cached}',
        'post_start_baseline',sample#>'{quality,post_start_baseline}'),
      'normalized_snapshot',jsonb_build_object('items',CASE WHEN jsonb_typeof(sample#>'{normalized_snapshot,items}')='array'
        THEN CASE WHEN jsonb_array_length(sample#>'{normalized_snapshot,items}')>0 THEN '[true]'::jsonb ELSE '[]'::jsonb END
        ELSE sample#>'{normalized_snapshot,items}' END)) ORDER BY ordinal)
    FROM jsonb_array_elements(detail.snapshot->'quota_samples') WITH ORDINALITY samples(sample,ordinal)
  ) ELSE detail.snapshot->'quota_samples' END)`;
const FACT_SNAPSHOTS = { full: 'detail.snapshot', csv: `${CSV_SNAPSHOT} AS snapshot`, report: `${REPORT_SNAPSHOT} AS snapshot` };

async function transaction(db, fn, isolation = '') {
  if (typeof db.connect !== 'function' || typeof db.totalCount !== 'number') return fn(db);
  const client = await db.connect();
  try { await client.query(`BEGIN ${isolation}`); const result = await fn(client); await client.query('COMMIT'); return result; }
  catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

function selectPreferredAttempts({ columns = '', joins = '', conditions, limit = '', byCycle = false }) {
  const keys = byCycle ? 'cycle_id,attempt_id' : 'attempt_id';
  return `SELECT DISTINCT ON(${keys}) ${keys},interval_id${columns}
    FROM quota_interval_requests request ${joins} WHERE ${conditions.join(' AND ')}
    ORDER BY ${keys},CASE relation WHEN 'certain' THEN 0 WHEN 'candidate' THEN 1 ELSE 2 END,request.version DESC,interval_id
    ${limit}`;
}

async function requestReportFactsByCycle(db, cycleIds) {
  const picked = selectPreferredAttempts({ conditions: ['cycle_id=ANY($1::uuid[])'], byCycle: true });
  const { rows } = await db.query(`WITH picked AS (${picked})
    SELECT picked.cycle_id,picked.attempt_id,${REPORT_SNAPSHOT} AS snapshot,detail.relation FROM picked
    JOIN quota_interval_requests detail USING (interval_id,attempt_id)
    ORDER BY picked.cycle_id,picked.attempt_id`, [cycleIds]);
  return groupRowsBy(rows, 'cycle_id');
}

async function requestFacts(db, cycleId, userId, { limit, afterAttemptId, candidateFilters, projection = 'full' } = {}) {
  const params = userId == null ? [cycleId] : [cycleId, String(userId)];
  const conditions = ['cycle_id=$1'];
  if (userId != null) conditions.push("snapshot->>'user_id'=$2");
  if (afterAttemptId) conditions.push(`attempt_id > $${params.push(afterAttemptId)}`);
  const candidates = [];
  for (const [key, field] of Object.entries(FACT_FILTERS)) {
    if (!candidateFilters?.[key]) continue;
    candidates.push(`(COALESCE(CASE jsonb_typeof(snapshot->'${field}')
      WHEN 'string' THEN snapshot->>'${field}' WHEN 'boolean' THEN snapshot->>'${field}'
      WHEN 'null' THEN 'null' END, 'undefined') COLLATE "C" = $${params.push(candidateFilters[key])} OR
      jsonb_typeof(snapshot->'${field}') IN ('number','array','object'))`);
  }
  const limitSql = limit == null ? '' : `LIMIT $${params.push(limit)}`;
  const selectedKeys = selectPreferredAttempts({ conditions, limit: candidates.length ? '' : limitSql });
  const candidateWhere = candidates.length ? `WHERE ${candidates.join(' AND ')}` : '';
  const result = await db.query(`WITH picked AS (
    ${selectedKeys}
  ) SELECT picked.attempt_id,${FACT_SNAPSHOTS[projection]},detail.relation FROM picked
    JOIN quota_interval_requests detail USING (interval_id,attempt_id)
    ${candidateWhere} ORDER BY attempt_id ${candidates.length ? limitSql : ''}`, params);
  return result.rows;
}

async function readCsvFacts(db, cycleId, userId, filters, limit) {
  const matches = [];
  let afterAttemptId;
  let pageSize = limit;
  while (matches.length < limit) {
    const candidates = await requestFacts(db, cycleId, userId, {
      limit: pageSize, afterAttemptId, candidateFilters: filters, projection: 'csv',
    });
    const matchingPage = filterFacts(candidates, filters);
    matches.push(...matchingPage);
    if (candidates.length < pageSize) break;
    afterAttemptId = candidates.at(-1).attempt_id;
    pageSize = matchingPage.length ? limit - matches.length : Math.min(limit, pageSize * 2);
  }
  return matches.slice(0, limit);
}
const INTERVAL_TOTALS = `SELECT SUM(observed_consumption)::text AS observed_consumption,SUM(percent_change)::text AS percent_change,
    COUNT(*)::int AS intervals FROM quota_change_intervals`;

async function readIntervalTotals(db, cycleId) {
  const { rows: [quota] } = await db.query(`${INTERVAL_TOTALS} WHERE cycle_id=$1`, [cycleId]);
  return quota;
}

async function readIntervalTotalsAndVersions(db, cycleId) {
  const { rows } = await db.query(`SELECT totals.*, history.version, history.reason, history.created_at
    FROM (${INTERVAL_TOTALS} WHERE cycle_id=$1) totals
    LEFT JOIN quota_cycle_reports history ON history.cycle_id=$1 ORDER BY history.version DESC`, [cycleId]);
  const { observed_consumption, percent_change, intervals } = rows[0];
  return { quota: { observed_consumption, percent_change, intervals },
    versions: rows.flatMap(({ version, reason, created_at }) => version == null ? [] : [{ version, reason, created_at }]) };
}

async function readReportPublicationInputs(db, cycleIds) {
  const { rows } = await db.query(`SELECT requested.cycle_id,totals.*,previous.version AS previous_version,previous.report AS previous_report
    FROM unnest($1::uuid[]) requested(cycle_id)
    CROSS JOIN LATERAL (${INTERVAL_TOTALS} WHERE cycle_id=requested.cycle_id) totals
    LEFT JOIN LATERAL (
      SELECT version,report FROM quota_cycle_reports WHERE cycle_id=requested.cycle_id ORDER BY version DESC LIMIT 1
    ) previous ON TRUE`, [cycleIds]);
  return new Map(rows.map(({ cycle_id, previous_version, previous_report, ...quota }) =>
    [cycle_id, { quota, previousVersion: previous_version, previousReport: previous_report }]));
}

function groupRowsBy(rows, field) {
  const groups = new Map();
  for (const { [field]: key, ...row } of rows) {
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups;
}
async function loadRequestSamples(db, attemptIds) {
  const { rows } = await db.query(`SELECT attempt_id,id,phase,observation_id,sample_age_ms,reused,quality,normalized_snapshot
    FROM request_quota_samples WHERE attempt_id=ANY($1::uuid[]) ORDER BY attempt_id,phase,id`, [attemptIds]);
  return groupRowsBy(rows, 'attempt_id');
}

function createRequestTableProbe(db) {
  let result;
  return () => result ??= db.query(`SELECT to_regclass('request_attempts') IS NOT NULL AS has_attempts,
    to_regclass('request_quota_samples') IS NOT NULL AS has_samples,
    ARRAY(SELECT attname::text FROM pg_attribute
      WHERE attrelid=to_regclass('request_attempts') AND attnum>0 AND NOT attisdropped) AS attempt_columns,
    EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass('request_attempts')
      AND attname='metadata' AND atttypid='jsonb'::regtype AND NOT attisdropped) AS jsonb_metadata`).then(({ rows }) => rows[0]);
}

function createRequestSampleReader(db, requestTables) {
  const cache = new Map();
  return async attemptIds => {
    const missing = attemptIds.filter(id => !cache.has(id));
    if (missing.length && (await requestTables()).has_samples) {
      const fresh = await loadRequestSamples(db, missing);
      for (const id of missing) cache.set(id, fresh.get(id) ?? []);
    }
    return cache;
  };
}

module.exports = { CSV_FIELDS, INTERVAL_SUMMARY_SNAPSHOT, transaction, selectPreferredAttempts, requestFacts, requestReportFactsByCycle, readCsvFacts, readIntervalTotals,
  readIntervalTotalsAndVersions, readReportPublicationInputs, loadRequestSamples, createRequestTableProbe, createRequestSampleReader };
