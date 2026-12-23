'use strict';

const { OVERVIEW_GROUPS, USER_RANKING_GROUPS, usageGroupingSql } = require('./usage-grouping');
const { splitUsageOverview } = require('./usage-overview-rows');
const { splitUserUsageBreakdown } = require('./user-usage-breakdown');

const { dimensions, groupBy } = usageGroupingSql({ ...OVERVIEW_GROUPS, ...USER_RANKING_GROUPS });

async function fetchArchivedUserOverview({ start, end, userId, modelId, requestSource, teamId, legacy }, db) {
  const params = [start, end, userId];
  const filters = ['agg_date BETWEEN $1::date AND $2::date', 'user_id = $3'];
  if (modelId) filters.push(`model_id = $${params.push(modelId)}`);
  if (requestSource) filters.push(`request_source = $${params.push(requestSource)}`);
  if (teamId) filters.push(`model_id IN (SELECT model_id FROM team_models WHERE team_id = $${params.push(teamId)})`);
  const metrics = ['request_count', 'tokens_used', 'cost', 'prompt_tokens', 'completion_tokens', 'cached_tokens', 'latency_sum', 'latency_count'];
  const columns = `agg_date AS day, request_source, model_id, api_key_id, ${metrics.join(', ')}`;
  const legacyFilter = legacy ? `AND agg_date BETWEEN $${params.push(legacy.start)}::date AND $${params.push(legacy.end)}::date` : '';
  const legacyCte = legacy ? `legacy AS MATERIALIZED (
      SELECT ${columns}, tracks_requests FROM usage_daily_agg WHERE ${filters.join(' AND ')} ${legacyFilter}
    ),` : '';
  const matchingGroup = `(legacy.day, legacy.model_id, legacy.api_key_id, legacy.request_source) =
    (purged.agg_date, purged.model_id, purged.api_key_id, purged.request_source)`;
  const snapshotRows = legacy ? `SELECT day, request_source, model_id, api_key_id, ${metrics.join(', ')}
    FROM legacy UNION ALL` : '';
  const purgedMetrics = legacy
    ? metrics.map(metric => `purged.${metric} - COALESCE(overlap.${metric}, 0) AS ${metric}`).join(', ')
    : metrics.map(metric => `purged.${metric}`).join(', ');
  const purgedJoins = legacy ? `LEFT JOIN legacy ON ${matchingGroup}
    LEFT JOIN (SELECT * FROM usage_purged_snapshot_overlap WHERE ${filters.join(' AND ')}) overlap ON legacy.tracks_requests
      AND (overlap.agg_date, overlap.user_id, overlap.model_id, overlap.api_key_id, overlap.request_source) =
          (purged.agg_date, purged.user_id, purged.model_id, purged.api_key_id, purged.request_source)` : '';
  const { rows } = await db.query(`
    WITH ${legacyCte} archive AS (
      ${snapshotRows}
      SELECT purged.agg_date AS day, purged.request_source, purged.model_id, purged.api_key_id,
        ${purgedMetrics}
      FROM (SELECT * FROM usage_purged_daily_agg WHERE ${filters.join(' AND ')}) purged
      ${purgedJoins}
      ${legacy ? 'WHERE legacy.tracks_requests IS DISTINCT FROM FALSE' : ''}
    ), grouped AS (
      SELECT ${dimensions},
        to_char(day, 'YYYY-MM-DD') AS date, request_source, NULLIF(model_id, '') AS model_id, api_key_id,
        SUM(request_count) AS requests, SUM(tokens_used) AS tokens, SUM(cost) AS cost,
        SUM(prompt_tokens) AS prompt_tokens, SUM(completion_tokens) AS completion_tokens,
        SUM(cached_tokens) AS cached_tokens,
        SUM(latency_sum)::numeric / NULLIF(SUM(latency_count), 0) AS avg_latency,
        SUM(latency_sum) AS latency_total, SUM(latency_count) AS latency_samples
      FROM archive
      ${groupBy}
    )
    SELECT grouped.*, COALESCE(models.name, api_keys.name) AS name, api_keys.key_prefix,
      COALESCE(models.series, '') AS model_series,
      COALESCE(models.icon_url, '') AS model_icon_url,
      COALESCE(models.alias, '') AS model_alias,
      COALESCE(models.upstream_model_id, '') AS model_upstream_model_id,
      COALESCE(model_providers.name, '') AS model_provider_name,
      COALESCE(model_providers.base_url, '') AS model_provider_base_url
    FROM grouped
    LEFT JOIN models ON grouped.dimensions IN ('source_model', 'model') AND models.id = grouped.model_id
    LEFT JOIN providers model_providers ON model_providers.id = models.provider
    LEFT JOIN api_keys ON grouped.dimensions = 'api_key' AND api_keys.id = grouped.api_key_id AND api_keys.user_id = $3
    WHERE grouped.dimensions <> 'api_key' OR api_keys.id IS NOT NULL
    ORDER BY date, requests DESC, request_source, model_id, api_key_id`, params);
  const { daily, sources, dailyBySource } = splitUsageOverview(rows, { user: true });
  const { byModel, byApiKey, bySourceModel } = splitUserUsageBreakdown(rows);
  return { daily, legacy, sources, dailyBySource, byModel, byApiKey, bySourceModel };
}

module.exports = { fetchArchivedUserOverview };
