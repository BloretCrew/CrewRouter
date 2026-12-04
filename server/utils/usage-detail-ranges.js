'use strict';

const { matchDailyUsageGroup, snapshotHasRequest } = require('./usage-daily-metrics');

function usageDetailDateFilter(params, { start, end, legacy }) {
  const range = `u.created_at >= $${params.push(start)}::date
    AND u.created_at < ($${params.push(end)}::date + INTERVAL '1 day')`;
  if (!legacy) return range;

  return `${range} AND NOT EXISTS (
    SELECT 1 FROM usage_daily_agg snapshot
    WHERE snapshot.agg_date BETWEEN $${params.push(legacy.start)}::date AND $${params.push(legacy.end)}::date
      AND ${matchDailyUsageGroup('snapshot', 'u')}
      AND (NOT snapshot.tracks_requests OR ${snapshotHasRequest('u.id')})
  )`;
}

module.exports = { usageDetailDateFilter };
