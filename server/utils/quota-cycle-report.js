'use strict';

const { addMoney } = require('./money');

const DIMENSIONS = ['user', 'team', 'model', 'project', 'client', 'key', 'session'];
const dimensionColumns = { user: 'user_id', team: 'team_id', model: 'model', project: 'project_id', client: 'source', key: 'api_key_id', session: 'session_id' };
const numericFields = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_creation_tokens', 'total_tokens', 'weighted_tokens', 'points'];
const FACT_FILTERS = { user_id: 'user_id', team_id: 'team_id', model_id: 'model', request_source: 'source', workspace_path: 'project_id', api_key_id: 'api_key_id' };

function summarize(rows) {
  const result = { attempts: rows.length, logical_requests: new Set(rows.map(row => row.snapshot.logical_request_id || row.attempt_id)).size,
    certain: 0, candidate: 0, pending: 0, success: 0, failed: 0, cancelled: 0, retries: 0, streaming: 0, unknown_usage: 0, estimated_usage: 0, inferred_terminal: 0,
    first_request_at: null, last_request_at: null, latency_ms: { p50: null, p95: null, p99: null }, throughput_per_second: null };
  for (const field of numericFields) result[field] = null;
  const latency = [];
  for (const { snapshot, relation } of rows) {
    if (snapshot.termination_quality?.end_time_inferred) result.inferred_terminal++;
    result[relation]++;
    if (snapshot.status === 'success') result.success++; else if (snapshot.status === 'cancelled') result.cancelled++; else result.failed++;
    if (snapshot.streaming) result.streaming++;
    if (snapshot.usage_quality === 'estimated') result.estimated_usage++;
    if (snapshot.usage_quality === 'unknown' || snapshot.total_tokens == null) result.unknown_usage++;
    for (const field of numericFields) if (snapshot[field] != null) result[field] = field === 'points' ? addMoney(result[field], snapshot[field]) : (result[field] || 0) + Number(snapshot[field]);
    if (snapshot.started_at && (!result.first_request_at || new Date(snapshot.started_at) < new Date(result.first_request_at))) result.first_request_at = snapshot.started_at;
    const last = snapshot.ended_at || snapshot.started_at;
    if (last && (!result.last_request_at || new Date(last) > new Date(result.last_request_at))) result.last_request_at = last;
    if (snapshot.ended_at && !snapshot.termination_quality?.end_time_inferred) latency.push(new Date(snapshot.ended_at) - new Date(snapshot.started_at));
  }
  result.retries = result.attempts - result.logical_requests;
  latency.sort((a, b) => a - b);
  for (const [key, percentile] of [['p50', .5], ['p95', .95], ['p99', .99]]) {
    if (!latency.length) continue;
    const index = (latency.length - 1) * percentile, lower = Math.floor(index), upper = Math.ceil(index);
    result.latency_ms[key] = latency[lower] + (latency[upper] - latency[lower]) * (index - lower);
  }
  const seconds = (new Date(result.last_request_at) - new Date(result.first_request_at)) / 1000;
  if (seconds > 0) result.throughput_per_second = result.attempts / seconds;
  return result;
}

function filterFacts(rows, options = {}) {
  const filters = Object.entries(FACT_FILTERS).filter(([key]) => options[key]);
  return rows.filter(row => filters.every(([key, field]) => String(row.snapshot[field]) === String(options[key])));
}

function captureCoverage(facts) {
  const result = { failed_samples: 0, unsupported_samples: 0, missing_samples: 0, post_start_baselines: 0, cached_samples: 0 };
  for (const row of facts) {
    const samples = row.snapshot.quota_samples || [];
    for (const phase of ['baseline', 'terminal']) {
      const phased = samples.filter(sample => sample.phase === phase);
      if (!phased.length || !phased.some(sample => sample.normalized_snapshot?.items?.length)) result.missing_samples++;
      for (const sample of phased) {
        const quality = sample.quality || {};
        if (['failed', 'rate_limited', 'pending', 'running'].includes(quality.status)) result.failed_samples++;
        if (quality.status === 'unsupported') result.unsupported_samples++;
        if (quality.post_start_baseline && phase === 'baseline') result.post_start_baselines++;
        if (sample.reused || quality.cached) result.cached_samples++;
      }
    }
  }
  result.gap = Object.values(result).some(value => value > 0);
  return result;
}

function buildReport(cycle, quota, facts, { userId, options = {}, coverage = captureCoverage(facts) } = {}) {
  const rows = filterFacts(facts, options);
  const summary = summarize(rows), dimensions = {};
  for (const dimension of DIMENSIONS) {
    const groups = new Map();
    for (const row of rows) {
      const key = row.snapshot[dimensionColumns[dimension]] ?? null;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    dimensions[dimension] = [...groups].map(([key, members]) => {
      const value = summarize(members);
      return { key, ...value, request_share: summary.attempts ? value.attempts / summary.attempts : null,
        token_share: summary.total_tokens > 0 ? (value.total_tokens || 0) / summary.total_tokens : null,
        points_share: summary.points > 0 ? (value.points || 0) / summary.points : null };
    }).sort((a, b) => b.attempts - a.attempts);
  }
  return { cycle, summary, dimensions, quota, contribution_scope: userId == null ? 'all_authorized_requests' : 'self',
    coverage: { exact_request_cost: false, platform_requests_complete: false, samples_preserved: true, requests_preserved: true, ...coverage },
    caveats: ['额度为区间观测，不是单请求账单；可能包含平台外使用。', '请求、Token和积分贡献比例不代表上游额度分摊。'] };
}

module.exports = { DIMENSIONS, FACT_FILTERS, numericFields, summarize, filterFacts, captureCoverage, buildReport };
