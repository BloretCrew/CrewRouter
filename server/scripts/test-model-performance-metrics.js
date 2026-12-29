'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  evaluatePerformanceSample,
  computeContentFlow,
  performanceStateForCount,
  performanceSortOrderSql,
} = require('../utils/model-performance');

function sample(overrides = {}) {
  return {
    isStream: true,
    completed: true,
    completionTokens: 500,
    reasoningTokens: 0,
    ttftMs: 200,
    generationMs: 2000,
    e2eMs: 2200,
    firstTextMs: 200,
    firstReasoningMs: null,
    flowMs: 1800,
    ...overrides,
  };
}

test('base sample requires success, stream, 100 output tokens and valid timings', () => {
  assert.equal(evaluatePerformanceSample(sample({ completionTokens: 99 })).decodeExclusion, 'output_below_min');
  assert.equal(evaluatePerformanceSample(sample({ isStream: false })).decodeExclusion, 'non_stream');
  assert.equal(evaluatePerformanceSample(sample({ completed: false })).decodeExclusion, 'incomplete');
  assert.equal(evaluatePerformanceSample(sample({ completionTokens: 0 })).decodeExclusion, 'missing_usage');
  assert.equal(evaluatePerformanceSample(sample({ ttftMs: null })).decodeExclusion, 'no_ttft');
  assert.equal(evaluatePerformanceSample(sample({ e2eMs: 100 })).decodeExclusion, 'invalid_timing');
  const atMinimum = evaluatePerformanceSample(sample({ completionTokens: 100, generationMs: 1000, flowMs: 900 }));
  assert.equal(atMinimum.performanceEligible, true);
  assert.equal(atMinimum.decodeEligible, true);
  assert.equal(atMinimum.decodeTokens, 100);
  assert.equal(atMinimum.decodeMs, 1000);
});

test('decode window enforces the 100ms boundary', () => {
  const short = evaluatePerformanceSample(sample({ completionTokens: 100, generationMs: 99, e2eMs: 299, flowMs: null }));
  assert.equal(short.performanceEligible, true);
  assert.equal(short.decodeEligible, false);
  assert.equal(short.decodeExclusion, 'short_window');
  const exact = evaluatePerformanceSample(sample({ completionTokens: 100, generationMs: 100, e2eMs: 300, flowMs: null }));
  assert.equal(exact.decodeEligible, true);
  assert.equal(exact.decodeMs, 100);
});

test('decode speed enforces the 10000 tokens/s boundary', () => {
  const over = evaluatePerformanceSample(sample({ completionTokens: 1001, generationMs: 100, flowMs: null }));
  assert.equal(over.decodeEligible, false);
  assert.equal(over.decodeExclusion, 'too_fast');
  const exact = evaluatePerformanceSample(sample({ completionTokens: 1000, generationMs: 100, flowMs: null }));
  assert.equal(exact.decodeEligible, true);
  assert.equal(exact.decodeTokens, 1000);
});

test('hidden reasoning counts only visible answer tokens from first text', () => {
  const visible = evaluatePerformanceSample(sample({
    completionTokens: 150,
    reasoningTokens: 50,
    ttftMs: 1000,
    firstReasoningMs: null,
    firstTextMs: 1200,
    generationMs: 500,
    e2eMs: 1500,
    flowMs: 250,
  }));
  assert.equal(visible.decodeEligible, true);
  assert.equal(visible.decodeTokens, 100);
  assert.equal(visible.decodeMs, 300);
  assert.equal(visible.decodeExclusion, null);
  const hidden = evaluatePerformanceSample(sample({
    completionTokens: 150,
    reasoningTokens: 50,
    firstTextMs: null,
    firstReasoningMs: null,
  }));
  assert.equal(hidden.performanceEligible, true);
  assert.equal(hidden.decodeEligible, false);
  assert.equal(hidden.decodeExclusion, 'hidden_reasoning');
});

test('visible reasoning starts the window at the reasoning signal', () => {
  const result = evaluatePerformanceSample(sample({
    completionTokens: 300,
    reasoningTokens: 100,
    ttftMs: 100,
    firstReasoningMs: 100,
    firstTextMs: 600,
    generationMs: 1400,
    e2eMs: 1500,
    flowMs: 500,
  }));
  assert.equal(result.decodeEligible, true);
  assert.equal(result.decodeTokens, 300);
  assert.equal(result.decodeMs, 1400);
});

test('all three held-response rules reject the throughput sample', () => {
  const heldFlow = evaluatePerformanceSample(sample({
    ttftMs: 200,
    generationMs: 2000,
    e2eMs: 2200,
    firstTextMs: 200,
    flowMs: 400,
  }));
  assert.equal(heldFlow.decodeExclusion, 'held_flow');

  const heldShort = evaluatePerformanceSample(sample({
    completionTokens: 100,
    ttftMs: 1201,
    generationMs: 300,
    e2eMs: 1501,
    firstTextMs: 1201,
    flowMs: null,
  }));
  assert.equal(heldShort.decodeExclusion, 'held_short_window');

  const heldAnswer = evaluatePerformanceSample(sample({
    completionTokens: 200,
    reasoningTokens: 10,
    ttftMs: 100,
    firstReasoningMs: 100,
    firstTextMs: 1000,
    generationMs: 1500,
    e2eMs: 1600,
    flowMs: null,
  }));
  assert.equal(heldAnswer.decodeExclusion, 'held_answer');
});

test('content flow uses the middle 80 percent of content bytes scaled to the whole', () => {
  assert.equal(computeContentFlow([
    { at: 100, bytes: 0 },
    { at: 1100, bytes: 100 },
    { at: 1600, bytes: 500 },
  ], 100), 625);
  assert.equal(computeContentFlow([{ at: 500, bytes: 500 }], 200), 1);
  assert.equal(computeContentFlow([], 200), null);
});

test('display state distinguishes no data, insufficient samples and enough samples', () => {
  assert.equal(performanceStateForCount(0), 'no_data');
  assert.equal(performanceStateForCount(4), 'insufficient');
  assert.equal(performanceStateForCount(5), 'ok');
});

test('throughput sorting groups rows with an unavailable throughput value after usable rows', () => {
  const order = performanceSortOrderSql('performance_tps_desc');
  assert.match(order, /state = 'ok' AND mps\.tps_p50 IS NOT NULL THEN 0 ELSE 1 END ASC/);
  assert.match(order, /tps_p50 DESC NULLS LAST/);
});
