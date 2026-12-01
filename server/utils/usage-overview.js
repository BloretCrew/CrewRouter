'use strict';

async function readUsageOverview(db, where, params, { user = false } = {}) {
  const { rows } = await db.query(`
    SELECT
      GROUPING(day, request_source${user ? ', hour' : ''}) AS dimensions,
      day AS date,
      request_source,
      ${user ? 'hour,' : ''}
      COUNT(*) AS requests,
      SUM(tokens_used) AS tokens,
      SUM(prompt_tokens) AS prompt_tokens,
      SUM(completion_tokens) AS completion_tokens,
      SUM(cached_tokens) AS cached_tokens,
      SUM(cost) AS cost,
      AVG(latency_ms) AS avg_latency
      ${user ? ', MIN(created_at) AS first_request, MAX(created_at) AS last_request' : ''}
    FROM (
      SELECT to_char(u.created_at, 'YYYY-MM-DD') AS day,
        COALESCE(NULLIF(u.request_source, ''), 'unknown') AS request_source,
        ${user ? 'EXTRACT(HOUR FROM u.created_at)::int AS hour, u.created_at,' : ''}
        u.tokens_used, u.prompt_tokens, u.completion_tokens, u.cached_tokens, u.cost, u.latency_ms
      FROM usage_records u
      ${where}
    ) detail
    GROUP BY GROUPING SETS ((day), (request_source), (day, request_source)${user ? ', (hour), ()' : ''})
    ORDER BY dimensions, date ASC, ${user ? 'hour ASC,' : ''} requests DESC, request_source ASC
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
    const metrics = { ...totals, prompt_tokens, completion_tokens, cached_tokens };
    switch (user ? dimensions : (dimensions << 1) | 1) {
      case 0b011:
        daily.push(user ? { date, ...metrics, avg_latency } : { date, ...metrics });
        break;
      case 0b101:
        sources.push({ request_source, ...metrics, avg_latency });
        break;
      case 0b001:
        dailyBySource.push({ date, request_source, ...totals });
        break;
      case 0b110:
        hourly.push({ hour, ...totals, cached_tokens });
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

module.exports = { readUsageOverview };
