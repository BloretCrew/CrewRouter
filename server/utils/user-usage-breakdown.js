'use strict';

const SOURCE_MODEL_LIMIT = 80;

function userUsageBreakdownSql(detailSql, groupedSql, limitSourceModels) {
  return `WITH filtered_usage AS MATERIALIZED (${detailSql}),
    grouped_usage AS MATERIALIZED (${groupedSql}), model_usage AS (
      SELECT * FROM grouped_usage WHERE dimensions = 'model'
      UNION ALL
      (SELECT * FROM grouped_usage WHERE dimensions = 'source_model'
       ${limitSourceModels ? `ORDER BY requests DESC, request_source ASC, model_id ASC LIMIT ${SOURCE_MODEL_LIMIT}` : ''})
    )
    SELECT usage.*, models.name, NULL AS key_prefix,
      COALESCE(models.series, '') AS model_series,
      COALESCE(models.icon_url, '') AS model_icon_url,
      COALESCE(models.alias, '') AS model_alias,
      COALESCE(models.upstream_model_id, '') AS model_upstream_model_id,
      COALESCE(model_providers.name, '') AS model_provider_name,
      COALESCE(model_providers.base_url, '') AS model_provider_base_url
    FROM model_usage usage
    LEFT JOIN models ON models.id = usage.model_id
    LEFT JOIN providers model_providers ON model_providers.id = models.provider
    UNION ALL
    SELECT usage.*, api_keys.name, api_keys.key_prefix, NULL AS model_series, NULL AS model_icon_url, NULL AS model_alias,
      NULL AS model_upstream_model_id, NULL AS model_provider_name, NULL AS model_provider_base_url
    FROM grouped_usage usage
    JOIN api_keys ON api_keys.id = usage.api_key_id
    WHERE usage.dimensions = 'api_key'
    UNION ALL
    SELECT usage.*, NULL AS name, NULL AS key_prefix, NULL AS model_series, NULL AS model_icon_url, NULL AS model_alias,
      NULL AS model_upstream_model_id, NULL AS model_provider_name, NULL AS model_provider_base_url FROM grouped_usage usage
    WHERE dimensions IN ('daily', 'source', 'daily_source', 'hourly', 'summary')
    UNION ALL
    (SELECT 'plugin', NULL, NULL, NULL, NULL, NULL,
        COUNT(*), SUM(usage.tokens_used), NULL, NULL, NULL, SUM(usage.cost), NULL, NULL, NULL, NULL, NULL,
        plugin.plugin_dim, NULL, NULL, NULL, NULL, NULL, NULL, NULL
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
    model_series, model_icon_url, model_alias,
    model_upstream_model_id, model_provider_name, model_provider_base_url,
    requests, tokens, prompt_tokens, completion_tokens, cached_tokens, cost, avg_latency, latency_total, latency_samples
  } of rows) {
    const totals = { requests, tokens, cost };
    switch (dimensions) {
      case 'plugin':
        byPlugin.push({ plugin_dim: name, ...totals });
        break;
      case 'model':
        byModel.push({
          model_id, model_name: name,
          ...(model_series ? { series: model_series } : {}),
          ...(model_icon_url ? { icon_url: model_icon_url } : {}),
          ...(model_alias ? { alias: model_alias } : {}),
          ...(model_upstream_model_id ? { upstream_model_id: model_upstream_model_id } : {}),
          ...(model_provider_name ? { provider_name: model_provider_name } : {}),
          ...(model_provider_base_url ? { provider_base_url: model_provider_base_url } : {}),
          ...totals, prompt_tokens, completion_tokens, cached_tokens, avg_latency, latency_total, latency_samples
        });
        break;
      case 'source_model':
        bySourceModel.push({
          request_source, model_id, model_name: name,
          ...(model_series ? { series: model_series } : {}),
          ...(model_alias ? { alias: model_alias } : {}),
          ...(model_icon_url ? { icon_url: model_icon_url } : {}),
          ...(model_upstream_model_id ? { upstream_model_id: model_upstream_model_id } : {}),
          ...(model_provider_name ? { provider_name: model_provider_name } : {}),
          ...(model_provider_base_url ? { provider_base_url: model_provider_base_url } : {}),
          ...totals
        });
        break;
      case 'api_key':
        byApiKey.push({ key_id: api_key_id, key_name: name, key_prefix, ...totals, cached_tokens });
        break;
    }
  }
  return { byModel, bySourceModel, byApiKey, byPlugin };
}

function addUsageFields(target, row, fields) {
  for (const field of fields) {
    if (row[field] != null) target[field] = (Number(target[field]) || 0) + Number(row[field]);
    else target[field] ??= null;
  }
}

function compareModelIds(left, right) {
  if (left == null) return Number(right != null);
  return right == null ? -1 : left.localeCompare(right);
}

function mergeUserModelUsage(detail, archived) {
  if (!archived.length) return detail.map(({ latency_total, latency_samples, ...row }) => row);
  const models = new Map();
  for (const row of [...detail, ...archived]) {
    const id = row.model_id || null;
    const model = models.get(id) ?? {
      model_id: id, model_name: row.model_name,
      ...(row.series ? { series: row.series } : {}),
      ...(row.alias ? { alias: row.alias } : {}),
      ...(row.icon_url ? { icon_url: row.icon_url } : {}),
      ...(row.upstream_model_id ? { upstream_model_id: row.upstream_model_id } : {}),
      ...(row.provider_name ? { provider_name: row.provider_name } : {}),
      ...(row.provider_base_url ? { provider_base_url: row.provider_base_url } : {})
    };
    addUsageFields(model, row, ['requests', 'tokens', 'cost', 'prompt_tokens', 'completion_tokens', 'cached_tokens', 'latency_total', 'latency_samples']);
    models.set(id, model);
  }
  return [...models.values()].sort((left, right) => right.requests - left.requests || compareModelIds(left.model_id, right.model_id))
    .map(({ latency_total, latency_samples, ...row }) => ({ ...row, avg_latency: latency_samples ? latency_total / latency_samples : null }));
}

function mergeUserApiKeyUsage(detail, archived) {
  if (!archived.length) return detail;
  const keys = new Map();
  for (const row of [...detail, ...archived]) {
    const { key_id, key_name, key_prefix } = row;
    const key = keys.get(key_id) ?? { key_id, key_name, key_prefix };
    addUsageFields(key, row, ['requests', 'tokens', 'cost', 'cached_tokens']);
    keys.set(key_id, key);
  }
  return [...keys.values()].sort((left, right) => right.requests - left.requests || left.key_id - right.key_id);
}

function mergeUserSourceModelUsage(detail, archived) {
  if (!archived.length) return detail;
  const combinations = new Map();
  for (const row of [...detail, ...archived]) {
    const { request_source, model_name, series, alias, icon_url, upstream_model_id, provider_name, provider_base_url } = row;
    const model_id = row.model_id || null;
    const id = JSON.stringify([request_source, model_id]);
    const combination = combinations.get(id) ?? {
      request_source, model_id, model_name,
      ...(series ? { series } : {}),
      ...(alias ? { alias } : {}),
      ...(icon_url ? { icon_url } : {}),
      ...(upstream_model_id ? { upstream_model_id } : {}),
      ...(provider_name ? { provider_name } : {}),
      ...(provider_base_url ? { provider_base_url } : {})
    };
    addUsageFields(combination, row, ['requests', 'tokens', 'cost']);
    combinations.set(id, combination);
  }
  return [...combinations.values()].sort((left, right) => right.requests - left.requests ||
    left.request_source.localeCompare(right.request_source) ||
    compareModelIds(left.model_id, right.model_id))
    .slice(0, SOURCE_MODEL_LIMIT);
}

module.exports = { userUsageBreakdownSql, splitUserUsageBreakdown, mergeUserModelUsage, mergeUserApiKeyUsage, mergeUserSourceModelUsage };
