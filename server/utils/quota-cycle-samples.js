'use strict';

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

const SAVE_SAMPLE = `WITH locked_series AS (
  SELECT 1 FROM quota_cycle_series
  WHERE account_id=$1 AND kind=$2 AND unit=$3 AND window_key=$4 FOR UPDATE
), inserted AS (
  INSERT INTO quota_cycle_samples(account_id,kind,unit,window_key,id,observation_id,provider_id,observed_at,snapshot)
  SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb FROM locked_series ON CONFLICT DO NOTHING
  RETURNING id,observation_id,provider_id,observed_at,snapshot
), accepted AS (
  UPDATE quota_cycle_series AS series SET dirty=TRUE,
    rebuild_required=series.rebuild_required OR $10 OR COALESCE(inserted.observed_at<=series.last_observed_at,FALSE),
    last_observed_at=GREATEST(series.last_observed_at,inserted.observed_at)
    FROM inserted WHERE series.account_id=$1 AND series.kind=$2 AND series.unit=$3 AND series.window_key=$4
    RETURNING inserted.*,series.rebuild_required,series.account_id,series.kind,series.unit,series.window_key
), progress AS (
  SELECT accepted.id,accepted.observation_id,accepted.provider_id,accepted.observed_at,accepted.snapshot,
    latest.id AS cycle_id,latest.final_snapshot,latest.version,latest.quality,
    last_interval.sequence AS last_sequence,last_interval.event AS last_event,last_interval.before_snapshot AS last_baseline
  FROM accepted LEFT JOIN LATERAL (
    SELECT id,final_snapshot,version,quality FROM quota_cycles
    WHERE NOT accepted.rebuild_required AND account_id=accepted.account_id AND kind=accepted.kind
      AND unit=accepted.unit AND window_key=accepted.window_key AND state!='invalidated'
    ORDER BY started_at DESC LIMIT 1 FOR UPDATE
  ) latest ON TRUE LEFT JOIN LATERAL (
    SELECT sequence,event,before_snapshot FROM quota_change_intervals WHERE cycle_id=latest.id ORDER BY sequence DESC LIMIT 1
  ) last_interval ON TRUE WHERE NOT accepted.rebuild_required
) SELECT EXISTS(SELECT 1 FROM locked_series) AS series_exists,progress.*
  FROM (SELECT 1) anchor LEFT JOIN progress ON TRUE`;

async function saveObservationSample(db, series, { sampleId, observationId, providerId, observedAt }, item) {
  const params = [...series, sampleId, String(observationId), providerId, observedAt,
    JSON.stringify(sampleSnapshot(item)), Boolean(item.quality?.correction)];
  let { rows: [row] } = await db.query(SAVE_SAMPLE, params);
  if (!row.series_exists) {
    await db.query(`INSERT INTO quota_cycle_series(account_id,kind,unit,window_key)
      VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`, series);
    [row] = (await db.query(SAVE_SAMPLE, params)).rows;
    if (!row.series_exists) throw new Error('配额样本序列初始化后不存在');
  }
  const { id, observation_id, provider_id, observed_at, snapshot, cycle_id, final_snapshot, version, quality,
    last_sequence, last_event, last_baseline } = row;
  if (!id) return null;
  return {
    sample: { id, observation_id, provider_id, observed_at, snapshot },
    cycle: cycle_id ? { id: cycle_id, final_snapshot, version, quality, last_sequence, last_event, last_baseline } : null,
  };
}

async function readLatestSeriesSamples(db, series) {
  const { rows } = await db.query(`WITH latest_samples AS (
    SELECT DISTINCT ON(observed_at) id,observed_at FROM quota_cycle_samples
    WHERE account_id=$1 AND kind=$2 AND unit=$3 AND window_key=$4
    ORDER BY observed_at,received_at DESC,id DESC
  ) SELECT sample.id,sample.observation_id,sample.provider_id,latest_samples.observed_at,sample.snapshot
    FROM latest_samples JOIN quota_cycle_samples sample USING (id)
    ORDER BY latest_samples.observed_at`, series);
  return rows;
}

module.exports = { saveObservationSample, readLatestSeriesSamples };
