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
        daily.push(user ? { date, ...metrics, avg_latency, latency_total, latency_samples } : { date, ...metrics });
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

function mergeUsageDailyRows(detail, archived, { bySource = false } = {}) {
  const rows = new Map();
  const metrics = bySource ? ['requests', 'tokens', 'cost'] : [
    'requests', 'tokens', 'cost', 'prompt_tokens', 'completion_tokens', 'cached_tokens', 'latency_total', 'latency_samples',
  ];
  for (const row of [...detail, ...archived]) {
    const key = bySource ? JSON.stringify([row.date, row.request_source]) : row.date;
    const previous = rows.get(key);
    if (!previous) {
      rows.set(key, { ...row });
      continue;
    }
    for (const metric of metrics) {
      if (row[metric] != null) previous[metric] = Number(previous[metric] ?? 0) + Number(row[metric]);
    }
    if (!bySource) previous.avg_latency = Number(previous.latency_samples) ? previous.latency_total / previous.latency_samples : null;
  }
  return [...rows.values()].sort((left, right) => left.date.localeCompare(right.date))
    .map(({ latency_total, latency_samples, ...row }) => row);
}

module.exports = { splitUsageOverview, mergeUsageDailyRows };
