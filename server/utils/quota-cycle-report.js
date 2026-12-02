'use strict';

const { toMoneyMicros, moneyMicrosToString } = require('./money');

const DIMENSIONS = ['user', 'team', 'model', 'project', 'client', 'key', 'session'];
const dimensionColumns = { user: 'user_id', team: 'team_id', model: 'model', project: 'project_id', client: 'source', key: 'api_key_id', session: 'session_id' };
const tokenFields = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_creation_tokens', 'total_tokens', 'weighted_tokens'];
const numericFields = [...tokenFields, 'points'];
const FACT_FILTERS = { user_id: 'user_id', team_id: 'team_id', model_id: 'model', request_source: 'source', workspace_path: 'project_id', api_key_id: 'api_key_id' };
const FAILED_SAMPLE_STATUSES = new Set(['failed', 'rate_limited', 'pending', 'running']);

const timestamp = value => new Date(value).getTime();

function summarize(rows, readTimestamp = timestamp, readPoints = toMoneyMicros) {
  const result = { attempts: rows.length, logical_requests: 0,
    certain: 0, candidate: 0, pending: 0, success: 0, failed: 0, cancelled: 0, retries: 0, streaming: 0, unknown_usage: 0, estimated_usage: 0, inferred_terminal: 0,
    first_request_at: null, last_request_at: null, latency_ms: { p50: null, p95: null, p99: null }, throughput_per_second: null };
  for (const field of numericFields) result[field] = null;
  const latency = [];
  const logicalRequests = new Set();
  let pointsMicros = null;
  let firstTime = 0;
  let lastTime = 0;
  for (const { attempt_id, snapshot, relation } of rows) {
    logicalRequests.add(snapshot.logical_request_id || attempt_id);
    if (snapshot.termination_quality?.end_time_inferred) result.inferred_terminal++;
    result[relation]++;
    if (snapshot.status === 'success') result.success++; else if (snapshot.status === 'cancelled') result.cancelled++; else result.failed++;
    if (snapshot.streaming) result.streaming++;
    if (snapshot.usage_quality === 'estimated') result.estimated_usage++;
    if (snapshot.usage_quality === 'unknown' || snapshot.total_tokens == null) result.unknown_usage++;
    for (const field of tokenFields) if (snapshot[field] != null) result[field] = (result[field] || 0) + Number(snapshot[field]);
    const { points } = snapshot;
    if (points != null) pointsMicros = (pointsMicros ?? 0n) + readPoints(points);
    const { started_at: startedAt, ended_at: endedAt } = snapshot;
    const start = readTimestamp(startedAt);
    const end = endedAt ? readTimestamp(endedAt) : start;
    if (startedAt && (!result.first_request_at || start < firstTime)) {
      result.first_request_at = startedAt;
      firstTime = start;
    }
    if ((endedAt || startedAt) && (!result.last_request_at || end > lastTime)) {
      result.last_request_at = endedAt || startedAt;
      lastTime = end;
    }
    if (endedAt && !snapshot.termination_quality?.end_time_inferred) latency.push(end - start);
  }
  if (pointsMicros !== null) result.points = moneyMicrosToString(pointsMicros);
  result.logical_requests = logicalRequests.size;
  result.retries = result.attempts - result.logical_requests;
  latency.sort((a, b) => a - b);
  for (const [key, percentile] of [['p50', .5], ['p95', .95], ['p99', .99]]) {
    if (!latency.length) continue;
    const index = (latency.length - 1) * percentile, lower = Math.floor(index), upper = Math.ceil(index);
    result.latency_ms[key] = latency[lower] + (latency[upper] - latency[lower]) * (index - lower);
  }
  const seconds = (lastTime - firstTime) / 1000;
  if (seconds > 0) result.throughput_per_second = result.attempts / seconds;
  return result;
}

function filterFacts(rows, options = {}) {
  const filters = Object.entries(FACT_FILTERS).filter(([key]) => options[key]);
  return filters.length ? rows.filter(row => filters.every(([key, field]) => String(row.snapshot[field]) === String(options[key]))) : rows;
}

function captureCoverage(facts) {
  const result = { failed_samples: 0, unsupported_samples: 0, missing_samples: 0, post_start_baselines: 0, cached_samples: 0 };
  for (const { snapshot } of facts) {
    let hasBaseline = false;
    let hasTerminal = false;
    for (const { phase, quality, reused, normalized_snapshot } of snapshot.quota_samples ?? []) {
      if (phase !== 'baseline' && phase !== 'terminal') continue;
      if (normalized_snapshot?.items?.length) {
        if (phase === 'baseline') hasBaseline = true;
        else hasTerminal = true;
      }
      if (FAILED_SAMPLE_STATUSES.has(quality?.status)) result.failed_samples++;
      if (quality?.status === 'unsupported') result.unsupported_samples++;
      if (phase === 'baseline' && quality?.post_start_baseline) result.post_start_baselines++;
      if (reused || quality?.cached) result.cached_samples++;
    }
    if (!hasBaseline) result.missing_samples++;
    if (!hasTerminal) result.missing_samples++;
  }
  result.gap = Object.values(result).some(value => value > 0);
  return result;
}

function cacheConversion(convert) {
  const cache = new Map();
  return value => {
    if (!cache.has(value)) cache.set(value, convert(value));
    return cache.get(value);
  };
}

function buildReport(cycle, quota, rows, { userId, dimension, coverage = captureCoverage(rows) } = {}) {
  const readTimestamp = cacheConversion(timestamp);
  const readPoints = cacheConversion(toMoneyMicros);
  const summary = summarize(rows, readTimestamp, readPoints), dimensions = {};
  for (const name of dimension ? [dimension] : DIMENSIONS) {
    const groups = new Map();
    for (const row of rows) {
      const key = row.snapshot[dimensionColumns[name]] ?? null;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    dimensions[name] = [...groups].map(([key, members]) => {
      const value = summarize(members, readTimestamp, readPoints);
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
