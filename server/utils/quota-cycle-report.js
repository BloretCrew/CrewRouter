'use strict';

const { toMoneyMicros, moneyMicrosToString } = require('./money');
const { resolveModelSeriesIcon } = require('./model-series');

const DIMENSIONS = ['user', 'team', 'model', 'project', 'client', 'key', 'session'];
const dimensionColumns = { user: 'user_id', team: 'team_id', model: 'model', project: 'project_id', client: 'source', key: 'api_key_id', session: 'session_id' };
const tokenFields = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_creation_tokens', 'total_tokens', 'weighted_tokens'];
const numericFields = [...tokenFields, 'points'];
const SUMMARY_SNAPSHOT_FIELDS = ['logical_request_id', 'started_at', 'ended_at', 'status', 'usage_quality', 'streaming',
  'termination_quality', ...numericFields];
const MODEL_IDENTITY_FIELDS = ['model_id', 'model_series', 'model_alias', 'model_upstream_model_id',
  'model_provider_name', 'model_provider_base_url', 'model_icon_url', 'model_series_icon_url'];
const FACT_FILTERS = { user_id: 'user_id', team_id: 'team_id', model_id: 'model', request_source: 'source', workspace_path: 'project_id', api_key_id: 'api_key_id' };
const FAILED_SAMPLE_STATUSES = new Set(['failed', 'rate_limited', 'pending', 'running']);
const LATENCY_PERCENTILES = [['p50', .5], ['p95', .95], ['p99', .99]];

const timestamp = value => new Date(value).getTime();

function prepareFact({ attempt_id, snapshot, relation }, readTimestamp, readPoints) {
  const { started_at: startedAt, ended_at: endedAt, points, status, usage_quality: usageQuality, total_tokens: totalTokens } = snapshot;
  const start = readTimestamp(startedAt);
  return { logicalId: snapshot.logical_request_id || attempt_id, relation, status, usageQuality,
    streaming: snapshot.streaming, unknown: usageQuality === 'unknown' || totalTokens == null,
    inferred: snapshot.termination_quality?.end_time_inferred, startedAt, endedAt, start,
    end: endedAt ? readTimestamp(endedAt) : start, points: points == null ? null : readPoints(points),
    tokens: tokenFields.map(field => {
      const value = field === 'total_tokens' ? totalTokens : snapshot[field];
      return value == null ? null : Number(value);
    }) };
}

function createSummary() {
  const result = { attempts: 0, logical_requests: 0,
    certain: 0, candidate: 0, pending: 0, success: 0, failed: 0, cancelled: 0, retries: 0, streaming: 0, unknown_usage: 0, estimated_usage: 0, inferred_terminal: 0,
    first_request_at: null, last_request_at: null, latency_ms: { p50: null, p95: null, p99: null }, throughput_per_second: null };
  for (const field of numericFields) result[field] = null;
  let firstLatency;
  let latencies;
  let firstLogicalId;
  let logicalRequests;
  let pointsMicros = null;
  let firstTime = 0;
  let lastTime = 0;
  function add({ logicalId, relation, status, streaming, usageQuality, unknown, inferred, startedAt, endedAt, start, end, points, tokens }) {
    result.attempts++;
    if (result.attempts === 1) firstLogicalId = logicalId;
    else if (logicalRequests) logicalRequests.add(logicalId);
    else if (logicalId !== firstLogicalId && !Object.is(logicalId, firstLogicalId)) {
      logicalRequests = new Set([firstLogicalId, logicalId]);
    }
    if (inferred) result.inferred_terminal++;
    result[relation]++;
    if (status === 'success') result.success++; else if (status === 'cancelled') result.cancelled++; else result.failed++;
    if (streaming) result.streaming++;
    if (usageQuality === 'estimated') result.estimated_usage++;
    if (unknown) result.unknown_usage++;
    for (let index = 0; index < tokenFields.length; index++) {
      const field = tokenFields[index];
      if (tokens[index] !== null) result[field] = (result[field] || 0) + tokens[index];
    }
    if (points !== null) pointsMicros = (pointsMicros ?? 0n) + points;
    if (startedAt && (!result.first_request_at || start < firstTime)) {
      result.first_request_at = startedAt;
      firstTime = start;
    }
    if ((endedAt || startedAt) && (!result.last_request_at || end > lastTime)) {
      result.last_request_at = endedAt || startedAt;
      lastTime = end;
    }
    if (endedAt && !inferred) {
      const duration = end - start;
      if (firstLatency === undefined) firstLatency = duration;
      else (latencies ??= [firstLatency]).push(duration);
    }
  }
  function finish() {
    if (pointsMicros !== null) result.points = moneyMicrosToString(pointsMicros);
    result.logical_requests = logicalRequests?.size ?? Number(result.attempts > 0);
    result.retries = result.attempts - result.logical_requests;
    if (latencies) {
      latencies.sort((left, right) => left - right);
      for (const [key, percentile] of LATENCY_PERCENTILES) {
        const index = (latencies.length - 1) * percentile, lower = Math.floor(index), upper = Math.ceil(index);
        result.latency_ms[key] = latencies[lower] + (latencies[upper] - latencies[lower]) * (index - lower);
      }
    } else if (firstLatency !== undefined) {
      const value = Number.isFinite(firstLatency) ? firstLatency + 0 : NaN;
      result.latency_ms.p50 = result.latency_ms.p95 = result.latency_ms.p99 = value;
    }
    const seconds = (lastTime - firstTime) / 1000;
    if (seconds > 0) result.throughput_per_second = result.attempts / seconds;
    return result;
  }
  return { add, finish };
}

function summarize(rows, readTimestamp = timestamp, readPoints = toMoneyMicros) {
  const summary = createSummary();
  for (const row of rows) summary.add(prepareFact(row, readTimestamp, readPoints));
  return summary.finish();
}

function filterFacts(rows, options = {}) {
  const filters = Object.entries(FACT_FILTERS).filter(([key]) => options[key]);
  return filters.length ? rows.filter(row => filters.every(([key, field]) => String(row.snapshot[field]) === String(options[key]))) : rows;
}

function captureCoverage(facts) {
  const result = { failed_samples: 0, unsupported_samples: 0, missing_samples: 0, post_start_baselines: 0, cached_samples: 0 };
  for (const { snapshot, coverage_samples: compact } of facts) {
    let hasBaseline = false;
    let hasTerminal = false;
    for (const sample of compact ?? snapshot.quota_samples ?? []) {
      const { phase, reused } = sample;
      if (phase !== 'baseline' && phase !== 'terminal') continue;
      const quality = compact ? sample : sample.quality;
      const itemCount = compact ? sample.item_count : sample.normalized_snapshot?.items?.length;
      if (itemCount) {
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
  const overall = createSummary();
  const dimensions = {};
  const grouped = (dimension ? [dimension] : DIMENSIONS).map(name => ({ name, column: dimensionColumns[name], groups: new Map(), identities: new Map() }));
  for (const row of rows) {
    const fact = prepareFact(row, readTimestamp, readPoints);
    overall.add(fact);
    for (const { name, column, groups, identities } of grouped) {
      const key = row.snapshot[column] ?? null;
      if (name === 'model') {
        const identity = identities.get(key) || {};
        for (const field of MODEL_IDENTITY_FIELDS) {
          if ((identity[field] == null || identity[field] === '') && row.snapshot[field] != null && row.snapshot[field] !== '') {
            identity[field] = row.snapshot[field];
          }
        }
        identities.set(key, identity);
      }
      const group = groups.get(key);
      if (!group) groups.set(key, fact);
      else if (group.add) group.add(fact);
      else {
        const accumulator = createSummary();
        accumulator.add(group);
        accumulator.add(fact);
        groups.set(key, accumulator);
      }
    }
  }
  const summary = overall.finish();
  for (const { name, groups, identities } of grouped) {
    dimensions[name] = Array.from(groups, ([key, group]) => {
      const accumulator = group.finish ? group : createSummary();
      if (!group.finish) accumulator.add(group);
      const value = accumulator.finish();
      const row = { key, ...value, request_share: summary.attempts ? value.attempts / summary.attempts : null,
        token_share: summary.total_tokens > 0 ? (value.total_tokens || 0) / summary.total_tokens : null,
        points_share: summary.points > 0 ? (value.points || 0) / summary.points : null };
      if (name === 'model') {
        const identity = identities.get(key) || {};
        const model = {
          id: identity.model_id || key || '',
          model_id: identity.model_id || key || '',
          name: key || '',
          upstream_model_id: identity.model_upstream_model_id || key || '',
          alias: identity.model_alias || '',
          series: identity.model_series || '',
          provider_name: identity.model_provider_name || '',
          provider_base_url: identity.model_provider_base_url || '',
          icon_url: identity.model_icon_url || '',
        };
        const seriesIcon = resolveModelSeriesIcon({
          ...model,
          series_icon_url: identity.model_series_icon_url || '',
        });
        Object.assign(row, {
          series_icon_url: seriesIcon,
          model_series_icon_url: seriesIcon,
          model_id: model.model_id,
          model_series: model.series,
          model_alias: model.alias,
          model_upstream_model_id: model.upstream_model_id,
          model_provider_name: model.provider_name,
          model_provider_base_url: model.provider_base_url,
          model_icon_url: model.icon_url,
          series: model.series,
          alias: model.alias,
          upstream_model_id: model.upstream_model_id,
          provider_name: model.provider_name,
          provider_base_url: model.provider_base_url,
          icon_url: model.icon_url,
        });
      }
      return row;
    }).sort((a, b) => b.attempts - a.attempts);
  }
  return { cycle, summary, dimensions, quota, contribution_scope: userId == null ? 'all_authorized_requests' : 'self',
    coverage: { exact_request_cost: false, platform_requests_complete: false, samples_preserved: true, requests_preserved: true, ...coverage },
    caveats: ['额度为区间观测，不是单请求账单；可能包含平台外使用。', '请求、Token和积分贡献比例不代表上游额度分摊。'] };
}

const REPORT_SNAPSHOT_FIELDS = [...SUMMARY_SNAPSHOT_FIELDS, ...Object.values(dimensionColumns), ...MODEL_IDENTITY_FIELDS];

module.exports = { DIMENSIONS, FACT_FILTERS, SUMMARY_SNAPSHOT_FIELDS, REPORT_SNAPSHOT_FIELDS, numericFields, summarize, filterFacts,
  captureCoverage, buildReport };
