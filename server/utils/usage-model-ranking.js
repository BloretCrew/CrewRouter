'use strict';

const { MODELS_LATERAL_JOIN } = require('./usage-logs-filter');

async function readUsageModelRanking(db, where, params) {
  const { rows } = await db.query(`
    SELECT
      COALESCE(m.id, u.model_id) AS model_id,
      COALESCE(m.name, u.model_id) AS model_name,
      SUM(u.requests)::bigint AS requests,
      SUM(u.tokens) AS tokens,
      SUM(u.cached_tokens) AS cached_tokens,
      SUM(u.cost) AS cost
    FROM (
      SELECT u.model_id, u.provider_id, COUNT(*) AS requests,
        SUM(u.tokens_used) AS tokens, SUM(u.cached_tokens) AS cached_tokens, SUM(u.cost) AS cost
      FROM usage_records u
      ${where}
      GROUP BY u.model_id, u.provider_id
    ) u
    ${MODELS_LATERAL_JOIN}
    GROUP BY COALESCE(m.id, u.model_id), COALESCE(m.name, u.model_id)
    ORDER BY requests DESC, model_id ASC
    LIMIT 20
  `, params);
  return rows;
}

module.exports = { readUsageModelRanking };
