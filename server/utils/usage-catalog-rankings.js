'use strict';

const { MODELS_LATERAL_JOIN } = require('./usage-logs-filter');

function usageCatalogRankingsSql() {
  return `
    WITH catalog_usage AS MATERIALIZED (
      SELECT dimensions, model_id, provider_id, request_source, requests, tokens, cached_tokens, cost
      FROM grouped_usage WHERE dimensions IN ('model_provider', 'source_model')
    ), top_models AS (
      SELECT COALESCE(m.id, u.model_id) AS model_id, COALESCE(m.name, u.model_id) AS model_name,
        SUM(u.requests)::bigint AS requests, SUM(u.tokens) AS tokens,
        SUM(u.cached_tokens) AS cached_tokens, SUM(u.cost) AS cost,
        COALESCE(m.series, '') AS model_series, COALESCE(m.icon_url, '') AS model_icon_url,
        COALESCE(m.alias, '') AS model_alias, COALESCE(m.upstream_model_id, '') AS model_upstream_model_id,
        COALESCE(provider.name, '') AS model_provider_name, COALESCE(provider.base_url, '') AS model_provider_base_url
      FROM (SELECT * FROM catalog_usage WHERE dimensions = 'model_provider') u
      ${MODELS_LATERAL_JOIN}
      LEFT JOIN providers provider ON provider.id = m.provider
      GROUP BY COALESCE(m.id, u.model_id), COALESCE(m.name, u.model_id), COALESCE(m.series, ''), COALESCE(m.icon_url, ''), COALESCE(m.alias, ''),
        COALESCE(m.upstream_model_id, ''), COALESCE(provider.name, ''), COALESCE(provider.base_url, '')
      ORDER BY requests DESC, model_id ASC
      LIMIT 20
    ), provider_totals AS (
      SELECT provider_id, SUM(requests)::bigint AS requests,
        SUM(tokens) AS tokens, SUM(cached_tokens) AS cached_tokens, SUM(cost) AS cost
      FROM catalog_usage WHERE dimensions = 'model_provider'
      GROUP BY provider_id
    ), top_providers AS (
      SELECT COALESCE(p.name, u.provider_id, '未知') AS provider,
        SUM(u.requests)::bigint AS requests, SUM(u.tokens) AS tokens,
        SUM(u.cached_tokens) AS cached_tokens, SUM(u.cost) AS cost
      FROM provider_totals u
      LEFT JOIN providers p ON u.provider_id = p.id
      GROUP BY COALESCE(p.name, u.provider_id, '未知')
      ORDER BY requests DESC, provider ASC
      LIMIT 20
    ), top_source_models AS (
      SELECT request_source, model_id, requests, tokens, cost
      FROM catalog_usage
      WHERE dimensions = 'source_model'
      ORDER BY requests DESC, request_source ASC, model_id ASC
      LIMIT 80
    )
    SELECT 'model' AS dimensions, model_id, model_name AS member_name, NULL AS request_source,
      requests, tokens, cached_tokens, cost, model_series, model_icon_url, model_alias,
      model_upstream_model_id, model_provider_name, model_provider_base_url FROM top_models
    UNION ALL
    SELECT 'provider', NULL, provider, NULL, requests, tokens, cached_tokens, cost,
      NULL::text, NULL::text, NULL::text, NULL::text, NULL::text, NULL::text FROM top_providers
    UNION ALL
    SELECT 'source_model', u.model_id, m.name, u.request_source, u.requests, u.tokens, NULL, u.cost,
      COALESCE(m.series, ''), COALESCE(m.icon_url, ''), COALESCE(m.alias, ''),
      COALESCE(m.upstream_model_id, ''), COALESCE(provider.name, ''), COALESCE(provider.base_url, '')
    FROM top_source_models u
    LEFT JOIN models m ON u.model_id = m.id
    LEFT JOIN providers provider ON provider.id = m.provider`;
}

function splitUsageCatalogRankings(rows) {
  const byModel = [];
  const byProvider = [];
  const bySourceModel = [];
  for (const {
    dimensions, model_id, member_name: name, request_source, requests, tokens, cached_tokens, cost,
    model_series, model_icon_url, model_alias, model_upstream_model_id, model_provider_name, model_provider_base_url
  } of rows) {
    if (dimensions === 'model') byModel.push({
      model_id, model_name: name,
      ...(model_series ? { series: model_series } : {}),
      ...(model_icon_url ? { icon_url: model_icon_url } : {}),
      ...(model_alias ? { alias: model_alias } : {}),
      ...(model_upstream_model_id ? { upstream_model_id: model_upstream_model_id } : {}),
      ...(model_provider_name ? { provider_name: model_provider_name } : {}),
      ...(model_provider_base_url ? { provider_base_url: model_provider_base_url } : {}),
      requests, tokens, cached_tokens, cost
    });
    else if (dimensions === 'provider') byProvider.push({ provider: name, requests, tokens, cached_tokens, cost });
    else if (dimensions === 'source_model') bySourceModel.push({
      request_source, model_id, model_name: name,
      ...(model_series ? { series: model_series } : {}),
      ...(model_icon_url ? { icon_url: model_icon_url } : {}),
      ...(model_alias ? { alias: model_alias } : {}),
      ...(model_upstream_model_id ? { upstream_model_id: model_upstream_model_id } : {}),
      ...(model_provider_name ? { provider_name: model_provider_name } : {}),
      ...(model_provider_base_url ? { provider_base_url: model_provider_base_url } : {}),
      requests, tokens, cost
    });
  }
  return { byModel, byProvider, bySourceModel };
}

module.exports = { usageCatalogRankingsSql, splitUsageCatalogRankings };
