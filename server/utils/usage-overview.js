'use strict';

const { userUsageBreakdownSql, splitUserUsageBreakdown } = require('./user-usage-breakdown');
const { usageOverviewWithMembershipSql, splitUsageMembershipRankings } = require('./usage-membership-rankings');

async function readUsageOverview(db, where, params, { user = false, membership = false } = {}) {
  const detailSql = `SELECT to_char(u.created_at, 'YYYY-MM-DD') AS day,
    COALESCE(NULLIF(u.request_source, ''), 'unknown') AS request_source,
    ${user ? 'EXTRACT(HOUR FROM u.created_at)::int AS hour, u.created_at, u.model_id, u.api_key_id, u.plugin_meta,' : ''}
    ${membership ? 'u.user_id,' : ''}
    u.tokens_used, u.prompt_tokens, u.completion_tokens, u.cached_tokens, u.cost, u.latency_ms
    FROM usage_records u
    ${where}`;
  const groupedSql = `
    SELECT
      GROUPING(day, request_source${user ? ', hour, model_id, api_key_id' : membership ? ', user_id' : ''}) AS dimensions,
      day AS date,
      request_source,
      ${user ? 'hour, model_id, api_key_id,' : ''}
      ${membership ? 'user_id,' : ''}
      COUNT(*) AS requests,
      SUM(tokens_used) AS tokens,
      SUM(prompt_tokens) AS prompt_tokens,
      SUM(completion_tokens) AS completion_tokens,
      SUM(cached_tokens) AS cached_tokens,
      SUM(cost) AS cost,
      AVG(latency_ms) AS avg_latency
      ${user ? ', MIN(created_at) AS first_request, MAX(created_at) AS last_request' : ''}
      ${membership ? ', SUM(latency_ms) AS latency_total, COUNT(latency_ms) AS latency_samples' : ''}
    FROM ${user ? 'filtered_usage' : `(${detailSql}) detail`}
    GROUP BY GROUPING SETS ((day), (request_source), (day, request_source)${user ? ', (hour), (), (model_id), (model_id, request_source), (api_key_id)' : membership ? ', (user_id)' : ''})`;
  const sql = user ? userUsageBreakdownSql(detailSql, groupedSql)
    : membership ? usageOverviewWithMembershipSql(groupedSql)
      : `${groupedSql} ORDER BY dimensions, date ASC, requests DESC, request_source ASC`;
  const { rows } = await db.query(sql, params);

  const daily = [];
  const hourly = [];
  const sources = [];
  const dailyBySource = [];
  let summary = {};
  for (const {
    dimensions, date, request_source, hour, requests, tokens, prompt_tokens, completion_tokens,
    cached_tokens, cost, avg_latency, first_request, last_request
  } of rows) {
    const totals = { requests, tokens, cost };
    const metrics = { ...totals, prompt_tokens, completion_tokens, cached_tokens };
    if (user && (dimensions & 3) !== 3) continue;
    switch (user ? dimensions >> 2 : membership ? dimensions : (dimensions << 1) | 1) {
      case 0b011:
        daily.push(user ? { date, ...metrics, avg_latency } : { date, ...metrics });
        break;
      case 0b101:
        sources.push({ request_source, ...metrics, avg_latency });
        break;
      case 0b001:
        dailyBySource.push({ date, request_source, ...totals });
        break;
      case 0b110:
        hourly.push({ hour, ...totals, cached_tokens });
        break;
      case 0b111:
        summary = {
          total_requests: requests,
          total_tokens: tokens,
          total_prompt_tokens: prompt_tokens,
          total_completion_tokens: completion_tokens,
          total_cached_tokens: cached_tokens,
          total_cost: cost,
          avg_latency,
          first_request,
          last_request
        };
        break;
    }
  }
  return { daily, hourly, sources, dailyBySource, summary,
    ...(user ? splitUserUsageBreakdown(rows) : membership ? splitUsageMembershipRankings(rows) : {}) };
}

module.exports = { readUsageOverview };
