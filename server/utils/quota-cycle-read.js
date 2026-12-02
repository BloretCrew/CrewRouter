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
const REPORT_SNAPSHOT = `${projectSnapshot('detail.snapshot', REPORT_SNAPSHOT_FIELDS)} AS snapshot,
  CASE WHEN jsonb_typeof(detail.snapshot->'quota_samples')='array' THEN (
    SELECT jsonb_agg(jsonb_build_object('phase',sample->'phase','reused',sample->'reused',
      'status',sample#>'{quality,status}','cached',sample#>'{quality,cached}',
      'post_start_baseline',sample#>'{quality,post_start_baseline}',
      'item_count',CASE jsonb_typeof(sample#>'{normalized_snapshot,items}')
        WHEN 'array' THEN to_jsonb(jsonb_array_length(sample#>'{normalized_snapshot,items}'))
        WHEN 'string' THEN to_jsonb(length(sample#>>'{normalized_snapshot,items}'))
        ELSE sample#>'{normalized_snapshot,items,length}' END))
    FROM jsonb_array_elements(detail.snapshot->'quota_samples') samples(sample)
    WHERE sample->>'phase' IN ('baseline','terminal')
  ) END AS coverage_samples`;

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

function cycleAttemptScope(cycleId, userId) {
  const params = userId == null ? [cycleId] : [cycleId, String(userId)];
  const conditions = ['cycle_id=$1'];
  if (userId != null) conditions.push("snapshot->>'user_id'=$2");
  return { params, conditions };
}

async function readCsvCandidates(db, cycleId, userId, { limit, afterAttemptId, candidateFilters }) {
  const { params, conditions } = cycleAttemptScope(cycleId, userId);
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
  ) SELECT picked.attempt_id,${CSV_SNAPSHOT} AS snapshot,detail.relation FROM picked
    JOIN quota_interval_requests detail USING (interval_id,attempt_id)
    ${candidateWhere} ORDER BY attempt_id ${candidates.length ? limitSql : ''}`, params);
  return result.rows;
}

async function readCsvFacts(db, cycleId, userId, filters, limit) {
  const matches = [];
  let afterAttemptId;
  let pageSize = limit;
  while (matches.length < limit) {
    const candidates = await readCsvCandidates(db, cycleId, userId, {
      limit: pageSize, afterAttemptId, candidateFilters: filters,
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

async function readJsonExportInputs(db, cycleId, userId) {
  const { params, conditions } = cycleAttemptScope(cycleId, userId);
  const picked = selectPreferredAttempts({ conditions });
  const { rows: [totals, ...rows] } = await db.query(`WITH picked AS (${picked})
    SELECT NULL::uuid AS attempt_id,NULL::jsonb AS snapshot,NULL::text AS relation,totals.*
    FROM (${INTERVAL_TOTALS} WHERE cycle_id=$1) totals
    UNION ALL
    SELECT picked.attempt_id,detail.snapshot,detail.relation,NULL,NULL,NULL
    FROM picked JOIN quota_interval_requests detail USING (interval_id,attempt_id)
    ORDER BY attempt_id NULLS FIRST`, params);
  const { observed_consumption, percent_change, intervals } = totals;
  const allFacts = rows.map(({ attempt_id, snapshot, relation }) => ({ attempt_id, snapshot, relation }));
  return { allFacts, quota: { observed_consumption, percent_change, intervals } };
}

async function readCurrentReportInputs(db, lookup, userId, includeVersions, expectedVersion) {
  const params = [...lookup.params];
  const eligibility = expectedVersion ? `version::text=$${params.push(String(expectedVersion))}` : 'TRUE';
  const conditions = ['cycle_id IN (SELECT id FROM eligible)'];
  if (userId != null) conditions.push(`snapshot->>'user_id'=$${params.push(String(userId))}`);
  const picked = selectPreferredAttempts({ conditions });
  const versionsSql = includeVersions ? 'history.version,history.reason,history.created_at'
    : 'NULL::integer AS version,NULL::text AS reason,NULL::timestamptz AS created_at';
  const historyJoin = includeVersions ? 'LEFT JOIN quota_cycle_reports history ON history.cycle_id=eligible.id' : '';
  const { rows } = await db.query(`WITH authorized AS (
    SELECT c.* FROM quota_cycles c WHERE c.id=$1 AND ${lookup.permission}
  ), eligible AS (SELECT id FROM authorized WHERE ${eligibility}), picked AS (${picked})
    SELECT to_jsonb(authorized) || jsonb_build_object('start_percent',start_percent::text,'end_percent',end_percent::text) AS cycle,
      ARRAY[started_at,ended_at,resets_at,exhausted_at,confirmed_at,reconciliation_due_at] AS cycle_times,
      NULL::uuid AS attempt_id,NULL::jsonb AS snapshot,NULL::jsonb AS coverage_samples,NULL::text AS relation,
      NULL::text AS observed_consumption,NULL::text AS percent_change,NULL::integer AS intervals,
      NULL::integer AS version,NULL::text AS reason,NULL::timestamptz AS created_at
    FROM authorized
    UNION ALL
    SELECT NULL,NULL,NULL,NULL,NULL,NULL,totals.*,${versionsSql}
    FROM eligible CROSS JOIN LATERAL (${INTERVAL_TOTALS} WHERE cycle_id=eligible.id) totals ${historyJoin}
    UNION ALL
    SELECT NULL,NULL,picked.attempt_id,${REPORT_SNAPSHOT},detail.relation,NULL,NULL,NULL,NULL,NULL,NULL
    FROM picked JOIN quota_interval_requests detail USING (interval_id,attempt_id)
    ORDER BY attempt_id NULLS FIRST,version DESC NULLS LAST`, params);
  let cycle;
  let quota;
  const versions = includeVersions ? [] : undefined;
  const facts = [];
  for (const { cycle: details, cycle_times, observed_consumption, percent_change, intervals,
    attempt_id, snapshot, relation, coverage_samples, version, reason, created_at } of rows) {
    if (attempt_id != null) facts.push({ attempt_id, snapshot, relation, coverage_samples });
    else if (details) {
      cycle = details;
      [cycle.started_at, cycle.ended_at, cycle.resets_at, cycle.exhausted_at, cycle.confirmed_at, cycle.reconciliation_due_at] = cycle_times;
    } else {
      quota ??= { observed_consumption, percent_change, intervals };
      if (version != null) versions.push({ version, reason, created_at });
    }
  }
  return { cycle, quota, facts, versions };
}

async function readReportPublicationInputs(db, cycleIds) {
  const picked = selectPreferredAttempts({ conditions: ['cycle_id=ANY($1::uuid[])'], byCycle: true });
  const { rows } = await db.query(`WITH picked AS (${picked}), inputs AS (
    SELECT requested.cycle_id,totals.*,previous.version AS previous_version,previous.report AS previous_report
    FROM unnest($1::uuid[]) requested(cycle_id)
    CROSS JOIN LATERAL (${INTERVAL_TOTALS} WHERE cycle_id=requested.cycle_id) totals
    LEFT JOIN LATERAL (
      SELECT version,report FROM quota_cycle_reports WHERE cycle_id=requested.cycle_id ORDER BY version DESC LIMIT 1
    ) previous ON TRUE
  ) SELECT cycle_id,NULL::uuid AS attempt_id,NULL::jsonb AS snapshot,NULL::jsonb AS coverage_samples,NULL::text AS relation,
    observed_consumption,percent_change,intervals,previous_version,previous_report FROM inputs
  UNION ALL
  SELECT picked.cycle_id,picked.attempt_id,${REPORT_SNAPSHOT},detail.relation,NULL,NULL,NULL,NULL,NULL
    FROM picked JOIN quota_interval_requests detail USING (interval_id,attempt_id)
  ORDER BY cycle_id,attempt_id NULLS FIRST`, [cycleIds]);
  const batches = new Map();
  for (const row of rows) {
    const { cycle_id, attempt_id } = row;
    if (attempt_id == null) {
      const { observed_consumption, percent_change, intervals, previous_version, previous_report } = row;
      batches.set(cycle_id, { facts: [], inputs: { quota: { observed_consumption, percent_change, intervals },
        previousVersion: previous_version, previousReport: previous_report } });
    } else {
      const { snapshot, relation, coverage_samples } = row;
      batches.get(cycle_id).facts.push({ attempt_id, snapshot, relation, coverage_samples });
    }
  }
  return batches;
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

module.exports = { CSV_FIELDS, INTERVAL_SUMMARY_SNAPSHOT, transaction, selectPreferredAttempts, readCsvFacts, readJsonExportInputs,
  readCurrentReportInputs, readReportPublicationInputs, loadRequestSamples, createRequestTableProbe, createRequestSampleReader };
