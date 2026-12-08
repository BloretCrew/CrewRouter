'use strict';

async function listReconciliationSeries(db, now) {
  const { rows } = await db.query(`SELECT account_id,kind,unit,window_key FROM quota_cycle_series WHERE dirty
    UNION ALL
    SELECT account_id,kind,unit,window_key FROM quota_cycle_series WHERE NOT dirty AND due_at <= $1
    ORDER BY account_id,kind,unit,window_key`, [now]);
  return rows;
}

async function lockObservationSeries(db, seriesKeys) {
  if (!seriesKeys.length) return;
  if (seriesKeys.length === 1) {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', seriesKeys);
    return;
  }
  await db.query(`SELECT pg_advisory_xact_lock(hashtextextended(series_key,0))
    FROM unnest($1::text[]) AS requested(series_key)
    ORDER BY (series_key::jsonb->>0)::uuid,series_key::jsonb->>1,series_key::jsonb->>2,series_key::jsonb->>3`, [seriesKeys]);
}

async function lockReconciliationSeries(db, series, now) {
  // 试锁：系列正被采集/请求事务占用时直接跳过，下一轮再对账，避免 2s lock_timeout 反复失败
  const { rows: [{ locked }] } = await db.query(
    'SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS locked', [JSON.stringify(series)]);
  if (!locked) return null;
  const { rows: [state] } = await db.query(`SELECT request_dirty,rebuild_required,CASE WHEN request_dirty THEN EXISTS(
    SELECT 1 FROM quota_cycle_dirty_attempts WHERE account_id=$1
  ) ELSE FALSE END AS has_dirty_attempts
    FROM quota_cycle_series WHERE account_id=$1 AND kind=$2 AND unit=$3 AND window_key=$4
      AND (dirty OR due_at <= $5) FOR UPDATE`, [...series, now]);
  return state;
}

async function readReconciliationWork(db, series, { request_dirty: requestDirty, has_dirty_attempts: hasDirtyAttempts }, rebuiltIds) {
  const allIntervals = requestDirty && !hasDirtyAttempts;
  const scopedAttempts = requestDirty && hasDirtyAttempts;
  const cycleFilter = allIntervals ? '' : `AND (
    c.id=ANY($5::uuid[]) OR c.ended_at IS NULL OR c.state='exhausted_pending_reconciliation'
    OR EXISTS(SELECT 1 FROM quota_change_intervals i WHERE i.cycle_id=c.id AND i.needs_link)
    ${scopedAttempts ? `OR EXISTS(SELECT 1 FROM quota_cycle_dirty_attempts d WHERE d.account_id=$1
      AND d.started_at<=COALESCE(c.ended_at,'infinity'::timestamptz) AND (d.ended_at IS NULL OR d.ended_at>c.started_at))` : ''}
  )`;
  const intervalFilter = allIntervals ? '' : `AND (i.needs_link
    ${scopedAttempts ? `OR EXISTS(SELECT 1 FROM quota_cycle_dirty_attempts d WHERE d.account_id=$1
      AND d.started_at<i.ended_at AND (d.ended_at IS NULL OR d.ended_at>i.started_at))` : ''}
  )`;
  const { rows } = await db.query(`WITH candidate_cycles AS (
    SELECT * FROM quota_cycles c WHERE account_id=$1 AND kind=$2 AND unit=$3 AND window_key=$4 AND state!='invalidated'
      ${cycleFilter}
  ) SELECT c.*,pending.intervals AS pending_intervals FROM candidate_cycles c
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('id',i.id,'started_at',date_trunc('milliseconds',i.started_at),
        'ended_at',date_trunc('milliseconds',i.ended_at),'event',i.event)
        ORDER BY i.sequence) AS intervals
      FROM quota_change_intervals i WHERE i.cycle_id=c.id AND NOT (c.id=ANY($5::uuid[]))
        ${intervalFilter}
    ) pending ON TRUE`, [...series, rebuiltIds]);
  return rows.map(({ pending_intervals, ...cycle }) => ({ cycle, intervals: pending_intervals ?? [] }));
}

async function finishReconciliationWork(db, finished, now, accountIds) {
  if (!accountIds.length) return;
  await db.query(`WITH finished AS (
    SELECT * FROM jsonb_to_recordset($1::jsonb) AS item(account_id uuid,kind text,unit text,window_key text)
  ), cleared AS (
    UPDATE quota_cycle_series AS series
    SET dirty=FALSE,request_dirty=FALSE,rebuild_required=FALSE,last_reconcile_at=$2,
      due_at=(SELECT c.reconciliation_due_at FROM quota_cycles c
        WHERE (c.account_id,c.kind,c.unit,c.window_key)=(series.account_id,series.kind,series.unit,series.window_key)
          AND c.state='exhausted_pending_reconciliation' AND c.confirmed_at IS NULL AND c.reconciliation_due_at IS NOT NULL
        ORDER BY c.reconciliation_due_at LIMIT 1)
    FROM finished WHERE (series.account_id,series.kind,series.unit,series.window_key)=
      (finished.account_id,finished.kind,finished.unit,finished.window_key)
    RETURNING series.account_id,series.kind,series.unit,series.window_key
  ) DELETE FROM quota_cycle_dirty_attempts d WHERE d.account_id=ANY($3::uuid[])
    AND NOT EXISTS(SELECT 1 FROM quota_cycle_series s WHERE s.account_id=d.account_id AND s.dirty
      AND NOT EXISTS(SELECT 1 FROM cleared WHERE (cleared.account_id,cleared.kind,cleared.unit,cleared.window_key)=
        (s.account_id,s.kind,s.unit,s.window_key)))`, [JSON.stringify(finished), now, accountIds]);
}

module.exports = { lockObservationSeries, listReconciliationSeries, lockReconciliationSeries, readReconciliationWork, finishReconciliationWork };
