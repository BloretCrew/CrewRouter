'use strict';

function userUsageBreakdownSql(detailSql, groupedSql) {
  return `WITH filtered_usage AS MATERIALIZED (${detailSql}),
    grouped_usage AS MATERIALIZED (${groupedSql}), model_usage AS (
      SELECT * FROM grouped_usage WHERE dimensions = 'model'
      UNION ALL
      (SELECT * FROM grouped_usage WHERE dimensions = 'source_model'
       ORDER BY requests DESC, request_source ASC, model_id ASC LIMIT 80)
    )
    SELECT usage.*, models.name, NULL AS key_prefix
    FROM model_usage usage
    LEFT JOIN models ON models.id = usage.model_id
    UNION ALL
    SELECT usage.*, api_keys.name, api_keys.key_prefix
    FROM grouped_usage usage
    JOIN api_keys ON api_keys.id = usage.api_key_id
    WHERE usage.dimensions = 'api_key'
    UNION ALL
    SELECT usage.*, NULL AS name, NULL AS key_prefix FROM grouped_usage usage
    WHERE dimensions IN ('daily', 'source', 'daily_source', 'hourly', 'summary')
    UNION ALL
    (SELECT 'plugin', NULL, NULL, NULL, NULL, NULL,
        COUNT(*), SUM(usage.tokens_used), NULL, NULL, NULL, SUM(usage.cost), NULL, NULL, NULL, NULL, NULL,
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
    requests, tokens, prompt_tokens, completion_tokens, cached_tokens, cost, avg_latency, latency_total, latency_samples
  } of rows) {
    const totals = { requests, tokens, cost };
    switch (dimensions) {
      case 'plugin':
        byPlugin.push({ plugin_dim: name, ...totals });
        break;
      case 'model':
        byModel.push({ model_id, model_name: name, ...totals, prompt_tokens, completion_tokens, cached_tokens, avg_latency, latency_total, latency_samples });
        break;
      case 'source_model':
        bySourceModel.push({ request_source, model_id, model_name: name, ...totals });
        break;
      case 'api_key':
        byApiKey.push({ key_id: api_key_id, key_name: name, key_prefix, ...totals, cached_tokens });
        break;
    }
  }
  return { byModel, bySourceModel, byApiKey, byPlugin };
}

function mergeUserModelUsage(detail, archived) {
  if (!archived.length) return detail.map(({ latency_total, latency_samples, ...row }) => row);
  const models = new Map();
  for (const row of [...detail, ...archived]) {
    const id = row.model_id || null;
    const model = models.get(id) ?? { model_id: id, model_name: row.model_name };
    for (const field of ['requests', 'tokens', 'cost', 'prompt_tokens', 'completion_tokens', 'cached_tokens', 'latency_total', 'latency_samples']) {
      if (row[field] != null) model[field] = (Number(model[field]) || 0) + Number(row[field]);
      else model[field] ??= null;
    }
    models.set(id, model);
  }
  return [...models.values()].sort((left, right) => right.requests - left.requests ||
    (left.model_id == null ? Number(right.model_id != null) : right.model_id == null ? -1 : left.model_id.localeCompare(right.model_id)))
    .map(({ latency_total, latency_samples, ...row }) => ({ ...row, avg_latency: latency_samples ? latency_total / latency_samples : null }));
}

module.exports = { userUsageBreakdownSql, splitUserUsageBreakdown, mergeUserModelUsage };
