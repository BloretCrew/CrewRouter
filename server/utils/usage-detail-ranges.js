'use strict';

const { normalizedUsageSourceSql } = require('./usage-request-source-sql');

function usageDetailDateFilter(params, { start, end, legacy }) {
  const range = `u.created_at >= $${params.push(start)}::date
    AND u.created_at < ($${params.push(end)}::date + INTERVAL '1 day')`;
  if (!legacy) return range;

  return `${range} AND NOT EXISTS (
    SELECT 1 FROM usage_daily_agg snapshot
    WHERE snapshot.agg_date BETWEEN $${params.push(legacy.start)}::date AND $${params.push(legacy.end)}::date
      AND snapshot.agg_date = u.created_at::date AND snapshot.user_id = u.user_id
      AND snapshot.model_id = COALESCE(u.model_id, '') AND snapshot.api_key_id = COALESCE(u.api_key_id, 0)
      AND snapshot.request_source = ${normalizedUsageSourceSql('u.request_source')}
      AND (NOT snapshot.tracks_requests OR EXISTS (
        SELECT 1 FROM usage_daily_snapshot_records membership WHERE membership.usage_id = u.id
      ))
  )`;
}

module.exports = { usageDetailDateFilter };
