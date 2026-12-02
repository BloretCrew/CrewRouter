'use strict';

const { userUsageBreakdownSql, splitUserUsageBreakdown } = require('./user-usage-breakdown');
const { adminUsageOverviewSql, splitUsageMembershipRankings } = require('./usage-membership-rankings');
const { splitUsageCatalogRankings } = require('./usage-catalog-rankings');
const { OVERVIEW_GROUPS, USER_RANKING_GROUPS, usageGroupingSql } = require('./usage-grouping');
const { splitUsageOverview } = require('./usage-overview-rows');
const { normalizedUsageSourceSql } = require('./usage-request-source-sql');

const USER_GROUPS = { hourly: ['hour'], summary: [], ...USER_RANKING_GROUPS };
const ADMIN_GROUPS = { member: ['user_id'], model_provider: ['model_id', 'provider_id'], provider: ['provider_id'], source_model: ['model_id', 'request_source'] };

async function readUsageOverview(db, where, params, { user = false, admin = false, limitSourceModels = true } = {}) {
  const { dimensions, groupBy } = usageGroupingSql({ ...OVERVIEW_GROUPS, ...(user ? USER_GROUPS : admin ? ADMIN_GROUPS : {}) });
  const detailSql = `SELECT to_char(u.created_at, 'YYYY-MM-DD') AS day,
    ${normalizedUsageSourceSql('u.request_source')} AS request_source,
    ${user ? 'EXTRACT(HOUR FROM u.created_at)::int AS hour, u.created_at, u.model_id, u.api_key_id, u.plugin_meta,' : ''}
    ${admin ? 'u.user_id, u.model_id, u.provider_id,' : ''}
    u.tokens_used, u.prompt_tokens, u.completion_tokens, u.cached_tokens, u.cost, u.latency_ms
    FROM usage_records u
    ${where}`;
  const groupedSql = `
    SELECT
      ${dimensions},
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
      ${user || admin ? ', SUM(latency_ms) AS latency_total, COUNT(latency_ms) AS latency_samples' : ''}
    FROM ${user ? 'filtered_usage' : `(${detailSql}) detail`}
    ${groupBy}`;
  const sql = user ? userUsageBreakdownSql(detailSql, groupedSql, limitSourceModels)
    : admin ? adminUsageOverviewSql(groupedSql)
      : `${groupedSql} ORDER BY dimensions, date ASC, requests DESC, request_source ASC`;
  const { rows } = await db.query(sql, params);
  return { ...splitUsageOverview(rows, { user }),
    ...(user ? splitUserUsageBreakdown(rows) : admin ? {
      catalogCounts: rows.find(row => row.catalog_counts)?.catalog_counts,
      ...splitUsageMembershipRankings(rows),
      ...splitUsageCatalogRankings(rows),
    } : {}) };
}

module.exports = { readUsageOverview };
