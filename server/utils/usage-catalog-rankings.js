'use strict';

const { MODELS_LATERAL_JOIN } = require('./usage-logs-filter');

const MODEL_PROVIDER_GROUP = 0b001;
const PROVIDER_GROUP = 0b101;
const SOURCE_MODEL_GROUP = 0b010;

async function readUsageCatalogRankings(db, where, params) {
  const { rows } = await db.query(`
    WITH catalog_usage AS MATERIALIZED (
      SELECT GROUPING(u.model_id, u.provider_id, u.request_source) AS grouping_mask,
        u.model_id, u.provider_id, u.request_source, COUNT(*) AS requests,
        SUM(u.tokens_used) AS tokens, SUM(u.cached_tokens) AS cached_tokens, SUM(u.cost) AS cost
      FROM (
        SELECT u.model_id, u.provider_id, COALESCE(NULLIF(u.request_source, ''), 'unknown') AS request_source,
          u.tokens_used, u.cached_tokens, u.cost
        FROM usage_records u
        ${where}
      ) u
      GROUP BY GROUPING SETS ((u.model_id, u.provider_id), (u.provider_id), (u.model_id, u.request_source))
    ), top_models AS (
      SELECT COALESCE(m.id, u.model_id) AS model_id, COALESCE(m.name, u.model_id) AS model_name,
        SUM(u.requests)::bigint AS requests, SUM(u.tokens) AS tokens,
        SUM(u.cached_tokens) AS cached_tokens, SUM(u.cost) AS cost
      FROM (SELECT * FROM catalog_usage WHERE grouping_mask = ${MODEL_PROVIDER_GROUP}) u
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
      WHERE u.grouping_mask = ${PROVIDER_GROUP}
      GROUP BY COALESCE(p.name, u.provider_id, '未知')
      ORDER BY requests DESC, provider ASC
      LIMIT 20
    ), top_source_models AS (
      SELECT request_source, model_id, requests, tokens, cost
      FROM catalog_usage
      WHERE grouping_mask = ${SOURCE_MODEL_GROUP}
      ORDER BY requests DESC, request_source ASC, model_id ASC
      LIMIT 80
    )
    SELECT 'model' AS dimension, model_id, model_name AS name, NULL AS request_source,
      requests, tokens, cached_tokens, cost FROM top_models
    UNION ALL
    SELECT 'provider', NULL, provider, NULL, requests, tokens, cached_tokens, cost FROM top_providers
    UNION ALL
    SELECT 'source_model', u.model_id, m.name, u.request_source, u.requests, u.tokens, NULL, u.cost
    FROM top_source_models u
    LEFT JOIN models m ON u.model_id = m.id
    ORDER BY dimension, requests DESC, request_source ASC, model_id ASC, name ASC
  `, params);

  const byModel = [];
  const byProvider = [];
  const bySourceModel = [];
  for (const { dimension, model_id, name, request_source, requests, tokens, cached_tokens, cost } of rows) {
    if (dimension === 'model') byModel.push({ model_id, model_name: name, requests, tokens, cached_tokens, cost });
    else if (dimension === 'provider') byProvider.push({ provider: name, requests, tokens, cached_tokens, cost });
    else bySourceModel.push({ request_source, model_id, model_name: name, requests, tokens, cost });
  }
  return { byModel, byProvider, bySourceModel };
}

module.exports = { readUsageCatalogRankings };
