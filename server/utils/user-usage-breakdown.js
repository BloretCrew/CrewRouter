'use strict';

const MODEL_GROUP = 0b011;
const SOURCE_MODEL_GROUP = 0b001;
const KEY_GROUP = 0b110;

async function readUserUsageBreakdown(db, where, params) {
  const { rows } = await db.query(`
    WITH grouped_usage AS MATERIALIZED (
      SELECT GROUPING(model_id, request_source, api_key_id) AS grouping_mask,
        model_id, request_source, api_key_id, COUNT(*) AS requests,
        SUM(tokens_used) AS tokens, SUM(prompt_tokens) AS prompt_tokens,
        SUM(completion_tokens) AS completion_tokens, SUM(cached_tokens) AS cached_tokens,
        SUM(cost) AS cost, AVG(latency_ms) AS avg_latency
      FROM (
        SELECT u.model_id, COALESCE(NULLIF(u.request_source, ''), 'unknown') AS request_source,
          u.api_key_id, u.tokens_used, u.prompt_tokens, u.completion_tokens, u.cached_tokens, u.cost, u.latency_ms
        FROM usage_records u
        ${where}
      ) detail
      GROUP BY GROUPING SETS ((model_id), (model_id, request_source), (api_key_id))
    ), model_usage AS (
      SELECT * FROM grouped_usage WHERE grouping_mask = ${MODEL_GROUP}
      UNION ALL
      (SELECT * FROM grouped_usage WHERE grouping_mask = ${SOURCE_MODEL_GROUP}
       ORDER BY requests DESC, request_source ASC, model_id ASC LIMIT 80)
    )
    SELECT usage.*, models.name, NULL AS key_prefix
    FROM model_usage usage
    LEFT JOIN models ON models.id = usage.model_id
    UNION ALL
    SELECT usage.*, api_keys.name, api_keys.key_prefix
    FROM grouped_usage usage
    JOIN api_keys ON api_keys.id = usage.api_key_id
    WHERE usage.grouping_mask = ${KEY_GROUP}
    ORDER BY grouping_mask, requests DESC, request_source ASC, model_id ASC, api_key_id ASC
  `, params);

  const byModel = [];
  const bySourceModel = [];
  const byApiKey = [];
  for (const {
    grouping_mask, model_id, request_source, api_key_id, name, key_prefix,
    requests, tokens, prompt_tokens, completion_tokens, cached_tokens, cost, avg_latency
  } of rows) {
    const totals = { requests, tokens, cost };
    switch (grouping_mask) {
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
  return { byModel, bySourceModel, byApiKey };
}

module.exports = { readUserUsageBreakdown };
