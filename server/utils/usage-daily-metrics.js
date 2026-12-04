'use strict';

const { normalizedUsageSourceSql } = require('./usage-request-source-sql');

const DAILY_USAGE_DIMENSIONS = {
  agg_date: prefix => `${prefix}created_at::date`,
  user_id: prefix => `COALESCE(${prefix}user_id, 0)`,
  model_id: prefix => `COALESCE(${prefix}model_id, '')`,
  api_key_id: prefix => `COALESCE(${prefix}api_key_id, 0)`,
  request_source: prefix => normalizedUsageSourceSql(`${prefix}request_source`),
};
const DAILY_USAGE_KEYS = Object.keys(DAILY_USAGE_DIMENSIONS).join(', ');
const DAILY_USAGE_GROUP = Object.values(DAILY_USAGE_DIMENSIONS).map(expression => expression('')).join(', ');

function matchDailyUsageGroup(snapshotAlias, usageAlias) {
  return Object.entries(DAILY_USAGE_DIMENSIONS)
    .map(([key, expression]) => `${snapshotAlias}.${key} = ${expression(`${usageAlias}.`)}`)
    .join(' AND ');
}

function snapshotHasRequest(usageId) {
  return `EXISTS (
    SELECT 1 FROM usage_daily_snapshot_records membership WHERE membership.usage_id = ${usageId}
  )`;
}

const DAILY_USAGE_METRICS = {
  request_count: 'COUNT(*)::bigint',
  tokens_used: 'COALESCE(SUM(tokens_used), 0)::bigint',
  cached_tokens: 'COALESCE(SUM(cached_tokens), 0)::bigint',
  weighted_tokens: 'COALESCE(SUM(weighted_tokens), 0)::bigint',
  cost: 'COALESCE(SUM(cost), 0)::numeric',
  latency_sum: 'COALESCE(SUM(latency_ms), 0)::bigint',
  latency_count: 'COUNT(latency_ms)',
  prompt_tokens: 'COALESCE(SUM(prompt_tokens), 0)::bigint',
  completion_tokens: 'COALESCE(SUM(completion_tokens), 0)::bigint',
};

module.exports = { DAILY_USAGE_KEYS, DAILY_USAGE_GROUP, DAILY_USAGE_METRICS, matchDailyUsageGroup, snapshotHasRequest };
