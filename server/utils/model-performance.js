'use strict';

/**
 * Shared model-card performance rules. Request capture, snapshot aggregation
 * and verification scripts all interpret samples through this module.
 */

const PERFORMANCE_SOURCE = 'gateway_stream';
const PERFORMANCE_POLICY_VERSION = 1;
const PERFORMANCE_WINDOW_HOURS = 24;
const PERFORMANCE_MIN_SAMPLES = 5;
const PERFORMANCE_MIN_OUTPUT_TOKENS = 100;
const MIN_DECODE_WINDOW_MS = 100;
const MAX_DECODE_SPEED_TPS = 10000;
const HELD_SHARE = 4;
const THINK_PACE = 20;
const HELD_WINDOW_MS = 1000;

const PERFORMANCE_COLUMN_TYPES = [
  ['performance_eligible', 'BOOLEAN'],
  ['decode_ms', 'INTEGER'],
  ['decode_tokens', 'INTEGER'],
  ['decode_eligible', 'BOOLEAN'],
  ['decode_exclusion', 'VARCHAR(40)'],
  ['first_text_ms', 'INTEGER'],
  ['first_reasoning_ms', 'INTEGER'],
  ['flow_ms', 'INTEGER'],
  ['metric_schema_version', 'INTEGER'],
];

function finiteNumber(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function positiveInteger(value) {
  const number = finiteNumber(value);
  if (number == null || number <= 0) return null;
  return Math.round(number);
}

/**
 * Content flow in ms: the time the middle 80% of content bytes took, scaled to
 * the whole. Events carry absolute timestamps and cumulative content bytes.
 */
function computeContentFlow(events, fromMs) {
  if (!Array.isArray(events) || events.length === 0) return null;
  const from = finiteNumber(fromMs);
  if (from == null || from <= 0) return null;
  let base = 0;
  for (const event of events) {
    if (event.at >= from) break;
    base = event.bytes;
  }
  const total = events[events.length - 1].bytes - base;
  if (total <= 0) return null;
  const at = share => {
    for (const event of events) {
      if (event.at >= from && (event.bytes - base) * 100 >= total * share) return event.at;
    }
    return events[events.length - 1].at;
  };
  return Math.max(Math.round(((at(90) - at(10)) * 10) / 8), 1);
}

/**
 * Evaluate one completed request. `performanceEligible` controls the TTFT and
 * total-time cohort; `decodeEligible` controls the throughput cohort.
 */
function evaluatePerformanceSample(input = {}) {
  const completionTokens = Math.max(0, Math.trunc(finiteNumber(input.completionTokens) || 0));
  const reasoningTokens = Math.max(0, Math.trunc(finiteNumber(input.reasoningTokens) || 0));
  const ttftMs = finiteNumber(input.ttftMs);
  const generationMs = finiteNumber(input.generationMs);
  const e2eMs = finiteNumber(input.e2eMs);
  const firstTextMs = finiteNumber(input.firstTextMs);
  const firstReasoningMs = finiteNumber(input.firstReasoningMs);
  const flowMs = finiteNumber(input.flowMs);
  const base = result => ({
    performanceEligible: false,
    decodeEligible: false,
    decodeTokens: null,
    decodeMs: null,
    decodeExclusion: result,
  });

  if (input.isStream !== true) return base('non_stream');
  if (input.completed !== true) return base('incomplete');
  if (completionTokens <= 0) return base('missing_usage');
  if (completionTokens < PERFORMANCE_MIN_OUTPUT_TOKENS) return base('output_below_min');
  if (ttftMs == null || ttftMs <= 0) return base('no_ttft');
  if (e2eMs == null || e2eMs < ttftMs) return base('invalid_timing');
  if (generationMs == null || generationMs < 0) return base('no_generation');

  const common = {
    performanceEligible: true,
    decodeEligible: false,
    decodeTokens: null,
    decodeMs: null,
    decodeExclusion: null,
  };
  const rejectDecode = reason => ({ ...common, decodeExclusion: reason });

  const endMs = ttftMs + generationMs;
  const answerTokens = Math.max(0, completionTokens - reasoningTokens);
  let outTokens = completionTokens;
  let startMs = ttftMs;

  if (reasoningTokens > 0 && !(firstReasoningMs > 0)) {
    if (!(firstTextMs > 0)) return rejectDecode('hidden_reasoning');
    outTokens = answerTokens;
    startMs = firstTextMs;
    if (outTokens <= 0) return rejectDecode('no_tokens');
  } else {
    if (firstReasoningMs > 0 && firstReasoningMs < startMs) startMs = firstReasoningMs;
    if (reasoningTokens > outTokens) return rejectDecode('no_tokens');
  }

  const windowMs = endMs - startMs;
  if (windowMs < MIN_DECODE_WINDOW_MS) return rejectDecode('short_window');
  if (outTokens * 1000 > MAX_DECODE_SPEED_TPS * windowMs) return rejectDecode('too_fast');

  const fromMs = reasoningTokens > 0 && firstTextMs > 0 ? firstTextMs : ttftMs;
  const tailMs = endMs - fromMs;
  if (tailMs < 0) return rejectDecode('invalid_timing');
  if (flowMs > 0 && flowMs * HELD_SHARE < tailMs) return rejectDecode('held_flow');
  if (windowMs < HELD_WINDOW_MS && startMs > HELD_SHARE * windowMs) return rejectDecode('held_short_window');
  if (reasoningTokens > 0 && firstTextMs > 0
    && answerTokens * (firstTextMs - ttftMs) > THINK_PACE * reasoningTokens * tailMs) {
    return rejectDecode('held_answer');
  }

  return {
    ...common,
    decodeEligible: true,
    decodeTokens: outTokens,
    decodeMs: windowMs,
    decodeExclusion: null,
  };
}

function performanceStateForCount(count, minSamples = PERFORMANCE_MIN_SAMPLES) {
  if (!count) return 'no_data';
  if (count < minSamples) return 'insufficient';
  return 'ok';
}

function performanceSortOrderSql(sort, snapshotAlias = 'mps') {
  const alias = snapshotAlias;
  const active = `CASE WHEN ${alias}.state = 'ok' THEN 0 ELSE 1 END ASC`;
  switch (sort) {
    case 'performance_ttft_asc':
      return `${active}, ${alias}.ttft_p50_ms ASC NULLS LAST, m.name ASC`;
    case 'performance_total_asc':
      return `${active}, ${alias}.total_p50_ms ASC NULLS LAST, m.name ASC`;
    case 'performance_tps_desc':
      return `CASE WHEN ${alias}.state = 'ok' AND ${alias}.tps_p50 IS NOT NULL THEN 0 ELSE 1 END ASC,
        ${alias}.tps_p50 DESC NULLS LAST, m.name ASC`;
    default:
      return null;
  }
}

module.exports = {
  PERFORMANCE_SOURCE,
  PERFORMANCE_POLICY_VERSION,
  PERFORMANCE_WINDOW_HOURS,
  PERFORMANCE_MIN_SAMPLES,
  PERFORMANCE_MIN_OUTPUT_TOKENS,
  MIN_DECODE_WINDOW_MS,
  MAX_DECODE_SPEED_TPS,
  HELD_SHARE,
  THINK_PACE,
  HELD_WINDOW_MS,
  PERFORMANCE_COLUMN_TYPES,
  evaluatePerformanceSample,
  computeContentFlow,
  performanceStateForCount,
  performanceSortOrderSql,
};
