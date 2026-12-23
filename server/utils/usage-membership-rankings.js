'use strict';

const { usageCatalogRankingsSql } = require('./usage-catalog-rankings');

function adminUsageOverviewSql(groupedSql) {
  return `WITH grouped_usage AS MATERIALIZED (${groupedSql}), member_usage AS (
      SELECT * FROM grouped_usage WHERE dimensions = 'member'
    ), top_users AS (
      SELECT * FROM member_usage
      ORDER BY requests DESC, user_id ASC
      LIMIT 100
    ), top_teams AS (
      SELECT teams.id AS team_id, COALESCE(teams.name, '未分配 Team') AS team_name,
        SUM(member_usage.requests)::bigint AS requests,
        SUM(member_usage.tokens) AS tokens, SUM(member_usage.cached_tokens) AS cached_tokens,
        SUM(member_usage.cost) AS cost,
        SUM(member_usage.latency_total)::numeric / NULLIF(SUM(member_usage.latency_samples), 0) AS avg_latency
      FROM member_usage
      LEFT JOIN users ON users.id = member_usage.user_id
      LEFT JOIN teams ON teams.id = users.team_id
      GROUP BY teams.id, COALESCE(teams.name, '未分配 Team')
      ORDER BY requests DESC, team_id ASC
      LIMIT 100
    ), usage_report AS (
    SELECT dimensions, date, request_source, requests, tokens, prompt_tokens, completion_tokens,
      cached_tokens, cost, avg_latency, NULL::int AS member_id, NULL::text AS member_name, NULL::text AS model_id,
      NULL::text AS model_series, NULL::text AS model_icon_url, NULL::text AS model_alias,
      NULL::text AS model_upstream_model_id, NULL::text AS model_provider_name, NULL::text AS model_provider_base_url
    FROM grouped_usage WHERE dimensions IN ('daily', 'source', 'daily_source')
    UNION ALL
    SELECT 'user', NULL, NULL, requests, tokens, NULL, NULL, cached_tokens, cost,
      latency_total::numeric / NULLIF(latency_samples, 0) AS avg_latency,
      top_users.user_id, COALESCE(users.username, '未知成员'), NULL,
      NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text
    FROM top_users
    LEFT JOIN users ON users.id = top_users.user_id
    UNION ALL
    SELECT 'team', NULL, NULL, requests, tokens, NULL, NULL, cached_tokens, cost, avg_latency, team_id, team_name, NULL,
      NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text
    FROM top_teams
    UNION ALL
    SELECT dimensions, NULL, request_source, requests, tokens, NULL, NULL, cached_tokens, cost,
      NULL, NULL, member_name, model_id, model_series, model_icon_url, model_alias,
      model_upstream_model_id, model_provider_name, model_provider_base_url
    FROM (${usageCatalogRankingsSql()}) catalog
    )
    SELECT usage_report.*, NULL::jsonb AS catalog_counts FROM usage_report
    UNION ALL
    SELECT 'catalog_counts', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
      jsonb_build_object(
        'users', (SELECT COUNT(*) FROM users),
        'models', (SELECT COUNT(*) FROM models WHERE enabled = TRUE),
        'apiKeys', (SELECT COUNT(*) FROM api_keys)
      )
    ORDER BY dimensions, date ASC, requests DESC, request_source ASC, member_id ASC, model_id ASC, member_name ASC`;
}

function splitUsageMembershipRankings(rows) {
  const byUser = [];
  const byTeam = [];
  for (const { dimensions, member_id, member_name, requests, tokens, cached_tokens, cost, avg_latency } of rows) {
    const metrics = { requests, tokens, cached_tokens, cost, avg_latency };
    if (dimensions === 'user') byUser.push({ user_id: member_id, user_name: member_name, ...metrics });
    if (dimensions === 'team') byTeam.push({ team_id: member_id, team_name: member_name, ...metrics });
  }
  return { byUser, byTeam };
}

module.exports = { adminUsageOverviewSql, splitUsageMembershipRankings };
