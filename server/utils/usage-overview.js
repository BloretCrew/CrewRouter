'use strict';

const { userUsageBreakdownSql, splitUserUsageBreakdown } = require('./user-usage-breakdown');
const { adminUsageOverviewSql, splitUsageMembershipRankings } = require('./usage-membership-rankings');
const { splitUsageCatalogRankings } = require('./usage-catalog-rankings');

async function readUsageOverview(db, where, params, { user = false, admin = false } = {}) {
  const detailSql = `SELECT to_char(u.created_at, 'YYYY-MM-DD') AS day,
    COALESCE(NULLIF(u.request_source, ''), 'unknown') AS request_source,
    ${user ? 'EXTRACT(HOUR FROM u.created_at)::int AS hour, u.created_at, u.model_id, u.api_key_id, u.plugin_meta,' : ''}
    ${admin ? 'u.user_id, u.model_id, u.provider_id,' : ''}
    u.tokens_used, u.prompt_tokens, u.completion_tokens, u.cached_tokens, u.cost, u.latency_ms
    FROM usage_records u
    ${where}`;
  const groupedSql = `
    SELECT
      GROUPING(day, request_source${user ? ', hour, model_id, api_key_id' : admin ? ', user_id, model_id, provider_id' : ''}) AS dimensions,
      day AS date,
      request_source,
      ${user ? 'hour, model_id, api_key_id,' : ''}
      ${admin ? 'user_id, model_id, provider_id,' : ''}
      COUNT(*) AS requests,
      SUM(tokens_used) AS tokens,
      SUM(prompt_tokens) AS prompt_tokens,
      SUM(completion_tokens) AS completion_tokens,
      SUM(cached_tokens) AS cached_tokens,
      SUM(cost) AS cost,
      AVG(latency_ms) AS avg_latency
      ${user ? ', MIN(created_at) AS first_request, MAX(created_at) AS last_request' : ''}
      ${admin ? ', SUM(latency_ms) AS latency_total, COUNT(latency_ms) AS latency_samples' : ''}
    FROM ${user ? 'filtered_usage' : `(${detailSql}) detail`}
    GROUP BY GROUPING SETS ((day), (request_source), (day, request_source)${user ? ', (hour), (), (model_id), (model_id, request_source), (api_key_id)' : admin ? ', (user_id), (model_id, provider_id), (provider_id), (model_id, request_source)' : ''})`;
  const sql = user ? userUsageBreakdownSql(detailSql, groupedSql)
    : admin ? adminUsageOverviewSql(groupedSql)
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
    if (dimensions < 0 || (user && (dimensions & 3) !== 3)) continue;
    switch (user ? dimensions >> 2 : ((admin ? dimensions >> 3 : dimensions) << 1) | 1) {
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
    ...(user ? splitUserUsageBreakdown(rows) : admin ? {
      catalogCounts: rows.find(row => row.catalog_counts)?.catalog_counts,
      ...splitUsageMembershipRankings(rows),
      ...splitUsageCatalogRankings(rows),
    } : {}) };
}

module.exports = { readUsageOverview };
