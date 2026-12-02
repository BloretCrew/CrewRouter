'use strict';

async function readItemBaselines(db, accountId, items, observedAt) {
  if (!items.length) return [];
  const exact = observedAt !== undefined;
  const params = [accountId, items.map(item => item.kind), items.map(item => item.unit), items.map(item => item.window_key)];
  if (exact) params.push(observedAt);
  const { rows } = await db.query(`SELECT COALESCE(raw.observed_at,daily.last_observed_at) AS observed_at,
    CASE WHEN raw.observed_at IS NOT NULL THEN raw.total ELSE daily.last_total END AS total,
    CASE WHEN raw.observed_at IS NOT NULL THEN raw.used ELSE daily.last_used END AS used,
    CASE WHEN raw.observed_at IS NOT NULL THEN raw.remaining ELSE daily.last_remaining END AS remaining,
    CASE WHEN raw.observed_at IS NOT NULL THEN raw.used_percent ELSE daily.last_used_percent END AS used_percent,
    raw.resets_at,daily.resets_at AS daily_resets_at,
    (raw.observed_at IS NOT NULL OR daily.account_id IS NOT NULL) AS has_baseline
    FROM unnest($2::text[],$3::text[],$4::text[]) WITH ORDINALITY AS item(kind,unit,window_key,position)
    LEFT JOIN LATERAL (
      SELECT observed_at,total,used,remaining,used_percent,resets_at FROM provider_quota_observation_items
      WHERE account_id=$1 AND kind=item.kind AND unit=item.unit AND window_key=item.window_key
        ${exact ? 'AND observed_at=$5::timestamptz ORDER BY id DESC' : 'ORDER BY observed_at DESC,id DESC'} LIMIT 1
    ) raw ON TRUE
    LEFT JOIN LATERAL (
      SELECT account_id,last_observed_at,last_total,last_used,last_remaining,last_used_percent,quality->>'last_resets_at' AS resets_at
      FROM provider_quota_daily_agg
      WHERE raw.observed_at IS NULL AND account_id=$1 AND kind=item.kind AND unit=item.unit AND window_key=item.window_key
        ${exact ? 'AND last_observed_at=$5::timestamptz' : 'AND sample_count>0 ORDER BY last_observed_at DESC'} LIMIT 1
    ) daily ON TRUE ORDER BY item.position`, params);
  return rows.map(({ has_baseline, daily_resets_at, ...row }) =>
    has_baseline ? { ...row, resets_at: row.resets_at ?? daily_resets_at } : undefined);
}

module.exports = { readItemBaselines };
