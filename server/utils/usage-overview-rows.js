'use strict';

function splitUsageOverview(rows, { user = false } = {}) {
  const daily = [];
  const hourly = [];
  const sources = [];
  const dailyBySource = [];
  let summary = {};
  for (const {
    dimensions, date, request_source, hour, requests, tokens, prompt_tokens, completion_tokens,
    cached_tokens, cost, avg_latency, first_request, last_request, latency_total, latency_samples
  } of rows) {
    const totals = { requests, tokens, cost };
    const metrics = { ...totals, prompt_tokens, completion_tokens, cached_tokens };
    switch (dimensions) {
      case 'daily':
        daily.push(user ? { date, ...metrics, avg_latency } : { date, ...metrics });
        break;
      case 'source':
        sources.push({ request_source, ...metrics, avg_latency, ...(user ? { latency_total, latency_samples } : {}) });
        break;
      case 'daily_source':
        dailyBySource.push({ date, request_source, ...totals });
        break;
      case 'hourly':
        hourly.push({ hour, ...totals, cached_tokens });
        break;
      case 'summary':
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

module.exports = { splitUsageOverview };
