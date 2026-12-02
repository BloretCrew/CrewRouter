'use strict';

const { normalizedUsageSourceSql } = require('./usage-request-source-sql');

const DAILY_USAGE_KEYS = 'agg_date, user_id, model_id, api_key_id, request_source';
const DAILY_USAGE_GROUP = `created_at::date, COALESCE(user_id, 0), COALESCE(model_id, ''),
  COALESCE(api_key_id, 0), ${normalizedUsageSourceSql('request_source')}`;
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

module.exports = { DAILY_USAGE_KEYS, DAILY_USAGE_GROUP, DAILY_USAGE_METRICS };
