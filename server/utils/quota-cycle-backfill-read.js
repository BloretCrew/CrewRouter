'use strict';

async function readBackfillHistory(db, series) {
  const { rows } = await db.query(`WITH locked_cycles AS (
    SELECT id,version,confirmed_at,started_at FROM quota_cycles
    WHERE account_id=$1 AND kind=$2 AND unit=$3 AND window_key=$4 FOR UPDATE
  ), preserved_keys AS (
    SELECT DISTINCT ON(r.attempt_id) r.attempt_id,r.interval_id
    FROM quota_interval_requests r JOIN locked_cycles c ON c.id=r.cycle_id
    ORDER BY r.attempt_id,c.started_at DESC,r.version DESC,r.interval_id
  ) SELECT id,version,confirmed_at,NULL::uuid AS attempt_id,NULL::jsonb AS snapshot FROM locked_cycles
    UNION ALL
    SELECT NULL,NULL,NULL,preserved_keys.attempt_id,detail.snapshot FROM preserved_keys
    JOIN quota_interval_requests detail USING (interval_id,attempt_id)`, series);
  const prior = new Map();
  const preserved = [];
  for (const { id, version, confirmed_at, attempt_id, snapshot } of rows) {
    if (id !== null) prior.set(id, { version, confirmed_at });
    else preserved.push({ attempt_id, snapshot });
  }
  return { prior, preserved };
}

module.exports = { readBackfillHistory };
