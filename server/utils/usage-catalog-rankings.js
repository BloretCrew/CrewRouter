'use strict';

const { MODELS_LATERAL_JOIN } = require('./usage-logs-filter');

const MODEL_PROVIDER_GROUP = 0b11100;
const PROVIDER_GROUP = 0b11110;
const SOURCE_MODEL_GROUP = 0b10101;

function usageCatalogRankingsSql() {
  return `
    WITH catalog_usage AS MATERIALIZED (
      SELECT dimensions, model_id, provider_id, request_source, requests, tokens, cached_tokens, cost
      FROM grouped_usage WHERE dimensions IN (${MODEL_PROVIDER_GROUP}, ${PROVIDER_GROUP}, ${SOURCE_MODEL_GROUP})
    ), top_models AS (
      SELECT COALESCE(m.id, u.model_id) AS model_id, COALESCE(m.name, u.model_id) AS model_name,
        SUM(u.requests)::bigint AS requests, SUM(u.tokens) AS tokens,
        SUM(u.cached_tokens) AS cached_tokens, SUM(u.cost) AS cost
      FROM (SELECT * FROM catalog_usage WHERE dimensions = ${MODEL_PROVIDER_GROUP}) u
      ${MODELS_LATERAL_JOIN}
      GROUP BY COALESCE(m.id, u.model_id), COALESCE(m.name, u.model_id)
      ORDER BY requests DESC, model_id ASC
      LIMIT 20
    ), top_providers AS (
      SELECT COALESCE(p.name, u.provider_id, '未知') AS provider,
        SUM(u.requests)::bigint AS requests, SUM(u.tokens) AS tokens,
        SUM(u.cached_tokens) AS cached_tokens, SUM(u.cost) AS cost
      FROM catalog_usage u
      LEFT JOIN providers p ON u.provider_id = p.id
      WHERE u.dimensions = ${PROVIDER_GROUP}
      GROUP BY COALESCE(p.name, u.provider_id, '未知')
      ORDER BY requests DESC, provider ASC
      LIMIT 20
    ), top_source_models AS (
      SELECT request_source, model_id, requests, tokens, cost
      FROM catalog_usage
      WHERE dimensions = ${SOURCE_MODEL_GROUP}
      ORDER BY requests DESC, request_source ASC, model_id ASC
      LIMIT 80
    )
    SELECT -3 AS dimensions, model_id, model_name AS name, NULL AS request_source,
      requests, tokens, cached_tokens, cost FROM top_models
    UNION ALL
    SELECT -4, NULL, provider, NULL, requests, tokens, cached_tokens, cost FROM top_providers
    UNION ALL
    SELECT -5, u.model_id, m.name, u.request_source, u.requests, u.tokens, NULL, u.cost
    FROM top_source_models u
    LEFT JOIN models m ON u.model_id = m.id`;
}

function splitUsageCatalogRankings(rows) {
  const byModel = [];
  const byProvider = [];
  const bySourceModel = [];
  for (const { dimensions, model_id, member_name: name, request_source, requests, tokens, cached_tokens, cost } of rows) {
    if (dimensions === -3) byModel.push({ model_id, model_name: name, requests, tokens, cached_tokens, cost });
    else if (dimensions === -4) byProvider.push({ provider: name, requests, tokens, cached_tokens, cost });
    else if (dimensions === -5) bySourceModel.push({ request_source, model_id, model_name: name, requests, tokens, cost });
  }
  return { byModel, byProvider, bySourceModel };
}

module.exports = { usageCatalogRankingsSql, splitUsageCatalogRankings };
