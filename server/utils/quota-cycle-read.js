'use strict';

const { buildReport } = require('./quota-cycle-report');

async function transaction(db, fn, isolation = '') {
  if (typeof db.connect !== 'function' || typeof db.totalCount !== 'number') return fn(db);
  const client = await db.connect();
  try { await client.query(`BEGIN ${isolation}`); const result = await fn(client); await client.query('COMMIT'); return result; }
  catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

async function requestFacts(db, cycleId, userId) {
  const result = await db.query(`SELECT DISTINCT ON(attempt_id) attempt_id,snapshot,relation FROM quota_interval_requests
    WHERE cycle_id=$1 ${userId == null ? '' : "AND snapshot->>'user_id'=$2"}
    ORDER BY attempt_id, CASE relation WHEN 'certain' THEN 0 WHEN 'candidate' THEN 1 ELSE 2 END,version DESC`,
  userId == null ? [cycleId] : [cycleId, String(userId)]);
  return result.rows;
}
async function report(db, cycle, facts, { userId, coverage } = {}) {
  const totals = await db.query(`SELECT SUM(observed_consumption)::text AS observed_consumption,SUM(percent_change)::text AS percent_change,
    COUNT(*)::int AS intervals FROM quota_change_intervals WHERE cycle_id=$1`, [cycle.id]);
  return buildReport(cycle, totals.rows[0], facts, { userId, coverage });
}

function groupRowsBy(rows, field) {
  const groups = new Map();
  for (const { [field]: key, ...row } of rows) {
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups;
}
async function requestSamplesByAttempt(db, attemptIds) {
  if (!attemptIds.length) return new Map();
  const exists = await db.query("SELECT to_regclass('request_quota_samples') AS name");
  if (!exists.rows[0]?.name) return new Map();
  return loadRequestSamples(db, attemptIds);
}

async function loadRequestSamples(db, attemptIds) {
  const { rows } = await db.query(`SELECT attempt_id,id,phase,observation_id,sample_age_ms,reused,quality,normalized_snapshot
    FROM request_quota_samples WHERE attempt_id=ANY($1::uuid[]) ORDER BY attempt_id,phase,id`, [attemptIds]);
  return groupRowsBy(rows, 'attempt_id');
}

function createRequestTableProbe(db) {
  let result;
  return () => result ??= db.query(`SELECT to_regclass('request_attempts') IS NOT NULL AS has_attempts,
    to_regclass('request_quota_samples') IS NOT NULL AS has_samples`).then(({ rows }) => rows[0]);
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

module.exports = { transaction, requestFacts, report, groupRowsBy, requestSamplesByAttempt, createRequestTableProbe, createRequestSampleReader };
