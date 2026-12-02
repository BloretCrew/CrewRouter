'use strict';

const MODEL_GROUP = 0b11101;
const SOURCE_MODEL_GROUP = 0b10101;
const KEY_GROUP = 0b11110;
const PLUGIN_GROUP = -1;

function userUsageBreakdownSql(detailSql, groupedSql) {
  return `WITH filtered_usage AS MATERIALIZED (${detailSql}),
    grouped_usage AS MATERIALIZED (${groupedSql}), model_usage AS (
      SELECT * FROM grouped_usage WHERE dimensions = ${MODEL_GROUP}
      UNION ALL
      (SELECT * FROM grouped_usage WHERE dimensions = ${SOURCE_MODEL_GROUP}
       ORDER BY requests DESC, request_source ASC, model_id ASC LIMIT 80)
    )
    SELECT usage.*, models.name, NULL AS key_prefix
    FROM model_usage usage
    LEFT JOIN models ON models.id = usage.model_id
    UNION ALL
    SELECT usage.*, api_keys.name, api_keys.key_prefix
    FROM grouped_usage usage
    JOIN api_keys ON api_keys.id = usage.api_key_id
    WHERE usage.dimensions = ${KEY_GROUP}
    UNION ALL
    SELECT usage.*, NULL AS name, NULL AS key_prefix FROM grouped_usage usage WHERE (dimensions & 3) = 3
    UNION ALL
    (SELECT ${PLUGIN_GROUP}, NULL, NULL, NULL, NULL, NULL,
        COUNT(*), SUM(usage.tokens_used), NULL, NULL, NULL, SUM(usage.cost), NULL, NULL, NULL,
        plugin.plugin_dim, NULL
     FROM filtered_usage usage
     CROSS JOIN LATERAL jsonb_object_keys(
       CASE WHEN jsonb_typeof(usage.plugin_meta) = 'object' THEN usage.plugin_meta END
     ) AS plugin(plugin_dim)
     WHERE usage.plugin_meta IS NOT NULL
     GROUP BY plugin.plugin_dim
     ORDER BY COUNT(*) DESC, plugin.plugin_dim ASC LIMIT 50)
    ORDER BY dimensions, date ASC, hour ASC, requests DESC, request_source ASC, model_id ASC, api_key_id ASC, name ASC`;
}

function splitUserUsageBreakdown(rows) {
  const byModel = [];
  const bySourceModel = [];
  const byApiKey = [];
  const byPlugin = [];
  for (const {
    dimensions, model_id, request_source, api_key_id, name, key_prefix,
    requests, tokens, prompt_tokens, completion_tokens, cached_tokens, cost, avg_latency
  } of rows) {
    const totals = { requests, tokens, cost };
    switch (dimensions) {
      case PLUGIN_GROUP:
        byPlugin.push({ plugin_dim: name, ...totals });
        break;
      case MODEL_GROUP:
        byModel.push({ model_id, model_name: name, ...totals, prompt_tokens, completion_tokens, cached_tokens, avg_latency });
        break;
      case SOURCE_MODEL_GROUP:
        bySourceModel.push({ request_source, model_id, model_name: name, ...totals });
        break;
      case KEY_GROUP:
        byApiKey.push({ key_id: api_key_id, key_name: name, key_prefix, ...totals, cached_tokens });
        break;
    }
  }
  return { byModel, bySourceModel, byApiKey, byPlugin };
}

module.exports = { userUsageBreakdownSql, splitUserUsageBreakdown };
