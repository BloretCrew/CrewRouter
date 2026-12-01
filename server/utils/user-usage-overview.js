'use strict';

async function readUserUsageOverview(db, detailFilter, params) {
  const { rows } = await db.query(`
    SELECT
      GROUPING(day, request_source, hour) AS dimensions,
      day AS date,
      request_source,
      hour,
      COUNT(*) AS requests,
      SUM(tokens_used) AS tokens,
      SUM(prompt_tokens) AS prompt_tokens,
      SUM(completion_tokens) AS completion_tokens,
      SUM(cached_tokens) AS cached_tokens,
      SUM(cost) AS cost,
      AVG(latency_ms) AS avg_latency,
      MIN(created_at) AS first_request,
      MAX(created_at) AS last_request
    FROM (
      SELECT to_char(ur.created_at, 'YYYY-MM-DD') AS day,
        COALESCE(NULLIF(ur.request_source, ''), 'unknown') AS request_source,
        EXTRACT(HOUR FROM ur.created_at)::int AS hour,
        ur.tokens_used, ur.prompt_tokens, ur.completion_tokens, ur.cached_tokens,
        ur.cost, ur.latency_ms, ur.created_at
      FROM usage_records ur
      WHERE ur.user_id = $1 ${detailFilter}
    ) detail
    GROUP BY GROUPING SETS ((day), (hour), (request_source), (day, request_source), ())
    ORDER BY dimensions, date ASC, hour ASC, requests DESC, request_source ASC
  `, params);

  const daily = [];
  const hourly = [];
  const sources = [];
  const dailyBySource = [];
  let summary = {};
  for (const {
    dimensions, date, request_source, hour, requests, tokens, prompt_tokens, completion_tokens,
    cached_tokens, cost, avg_latency, first_request, last_request
  } of rows) {
    const totals = { requests, tokens, cost };
    const metrics = { ...totals, prompt_tokens, completion_tokens, cached_tokens, avg_latency };
    switch (dimensions) {
      case 0b011:
        daily.push({ date, ...metrics });
        break;
      case 0b110:
        hourly.push({ hour, ...totals, cached_tokens });
        break;
      case 0b101:
        sources.push({ request_source, ...metrics });
        break;
      case 0b001:
        dailyBySource.push({ date, request_source, ...totals });
        break;
      case 0b111:
        summary = {
          total_requests: requests,
          total_tokens: tokens,
          total_prompt_tokens: prompt_tokens,
          total_completion_tokens: completion_tokens,
          total_cached_tokens: cached_tokens,
          total_cost: cost,
          avg_latency,
          first_request,
          last_request
        };
        break;
    }
  }
  return { daily, hourly, sources, dailyBySource, summary };
}

module.exports = { readUserUsageOverview };
