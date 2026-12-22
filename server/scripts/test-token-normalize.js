'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { normalizeUsageTokens, mergeAnthropicUsageSnapshot, mergeOpenAIUsageSnapshot } = require('../utils/token-normalize');

test('OpenAI partial snapshots retain count details and invalidate stale totals', () => {
  const first = { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15, prompt_tokens_details: { cached_tokens: 2, image_tokens: 6 } };
  const usage = {};
  mergeOpenAIUsageSnapshot(usage, first);
  mergeOpenAIUsageSnapshot(usage, { prompt_tokens_details: { cached_tokens: 0, image_tokens: null } });
  assert.equal(usage.total_tokens, 15);
  mergeOpenAIUsageSnapshot(usage, { output_tokens: '4', output_tokens_details: { reasoning_tokens: 2 } });
  assert.equal(usage.total_tokens, undefined);
  assert.equal(first.prompt_tokens_details.cached_tokens, 2);
  assert.equal(usage.output_tokens_details.reasoning_tokens, 2);
  assert.deepEqual(normalizeUsageTokens(usage), {
    promptTokens: 12, completionTokens: 4, totalTokens: 16, cachedTokens: 0, cacheCreationTokens: 0, imageTokens: 6,
  });
  assert.equal(normalizeUsageTokens({ input_tokens_details: { cached_tokens: 3 } }).cachedTokens, 3);
});

test('OpenAI snapshots keep numeric totals and cache corrections consistent across aliases', () => {
  const usage = {};
  mergeOpenAIUsageSnapshot(usage, { prompt_tokens: 12, completion_tokens: 3, total_tokens: 19, cached_tokens: 8, cache_write_tokens: 6 });
  mergeOpenAIUsageSnapshot(usage, { input_tokens: '12', output_tokens: '3', input_tokens_details: { cached_tokens: 0, cache_write_tokens: 4 } });
  assert.throws(() => mergeOpenAIUsageSnapshot(usage, { output_tokens: -1 }), /Invalid token count/);
  mergeOpenAIUsageSnapshot(usage, { output_tokens: -1, prompt_tokens_details: { cached_tokens: false }, cache_write_tokens: -1 }, { strict: false });
  assert.equal(usage.total_tokens, 19);
  assert.deepEqual(normalizeUsageTokens(usage), {
    promptTokens: 12, completionTokens: 3, totalTokens: 15, cachedTokens: 0, cacheCreationTokens: 4, imageTokens: null,
  });
  mergeOpenAIUsageSnapshot(usage, { cached_tokens: 1, cache_creation_input_tokens: 0 });
  assert.deepEqual(usage.input_tokens_details, { cached_tokens: 1, cache_write_tokens: 0 });
  mergeOpenAIUsageSnapshot(usage, { output_tokens: 5, total_tokens: -1 });
  assert.equal(usage.total_tokens, undefined);
});

test('OpenAI details retain prior snapshots as reasoning and cache aliases change', () => {
  const usage = {};
  mergeOpenAIUsageSnapshot(usage, {
    prompt_tokens_details: { cached_tokens: 3, audio_tokens: 1 }, completion_tokens_details: { reasoning_tokens: 4 },
  });
  const earlier = { ...usage };
  mergeOpenAIUsageSnapshot(usage, { input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: '0' } });
  mergeOpenAIUsageSnapshot(usage, { completion_tokens_details: { reasoning_tokens: -1 } });
  assert.deepEqual(earlier.prompt_tokens_details, { cached_tokens: 3, audio_tokens: 1 });
  assert.deepEqual(earlier.completion_tokens_details, { reasoning_tokens: 4 });
  assert.deepEqual(usage.prompt_tokens_details, { cached_tokens: 0, audio_tokens: 1 });
  assert.equal(usage.completion_tokens_details.reasoning_tokens, 0);
  assert.equal(usage.output_tokens_details.reasoning_tokens, 0);
});

test('Anthropic cumulative snapshots preserve absent fields and apply explicit zeroes and image aliases', () => {
  const usage = {};
  mergeAnthropicUsageSnapshot(usage, { input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 10, image_tokens: 5 });
  mergeAnthropicUsageSnapshot(usage, { cache_creation_input_tokens: 4, output_tokens: null, imageTokens: 2 });
  mergeAnthropicUsageSnapshot(usage, { cache_read_input_tokens: 0 });
  assert.throws(() => mergeAnthropicUsageSnapshot(usage, { cache_creation_input_tokens: -1 }), /Invalid token count/);
  mergeAnthropicUsageSnapshot(usage, { cache_creation_input_tokens: -1 }, { strict: false });
  assert.deepEqual(normalizeUsageTokens(usage, 'anthropic'), {
    promptTokens: 11, completionTokens: 3, totalTokens: 14, cachedTokens: 0, cacheCreationTokens: 4, imageTokens: 2,
  });
});

test('Anthropic snapshots apply cumulative numeric strings without concatenation', () => {
  const usage = {};
  mergeAnthropicUsageSnapshot(usage, { input_tokens: '2', cache_read_input_tokens: '10', cache_creation_input_tokens: '3' });
  mergeAnthropicUsageSnapshot(usage, { output_tokens: '4', cache_read_input_tokens: '0' });
  assert.deepEqual(usage, { input_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 3, output_tokens: 4 });
  assert.equal(normalizeUsageTokens(usage, 'anthropic').totalTokens, 9);
});

test('OpenAI cache aliases and per-choice/timing usage snapshots are recognized', () => {
  assert.equal(normalizeUsageTokens({ prompt_tokens: 10, completion_tokens: 1, prompt_cache_hit_tokens: 6 }).cachedTokens, 6);
  assert.equal(normalizeUsageTokens({ prompt_tokens: 10, completion_tokens: 1, num_cached_tokens: 7 }).cachedTokens, 7);
  assert.equal(normalizeUsageTokens({ prompt_tokens: 10, completion_tokens: 1, choices: [{ usage: { cached_tokens: 4 } }] }).cachedTokens, 4);
  assert.equal(normalizeUsageTokens({ prompt_tokens: 10, completion_tokens: 1, timings: { cache_n: 5 } }).cachedTokens, 5);
  const snapshot = {};
  mergeOpenAIUsageSnapshot(snapshot, { prompt_tokens: 10, completion_tokens: 1, choices: [{ usage: { cached_tokens: 3 } }] });
  mergeOpenAIUsageSnapshot(snapshot, { timings: { cached_tokens: 5 } });
  assert.equal(normalizeUsageTokens(snapshot).cachedTokens, 5);
  assert.equal(normalizeUsageTokens({ prompt_tokens: 10, completion_tokens: 1, input_tokens_details: { cache_creation_tokens: 2 } }).cacheCreationTokens, 2);
});

test('Gemini tool-use prompt tokens join canonical prompt and totals', () => {
  assert.deepEqual(normalizeUsageTokens({
    promptTokenCount: 8, toolUsePromptTokenCount: 2, candidatesTokenCount: 3, thoughtsTokenCount: 1,
  }, 'gemini'), {
    promptTokens: 10, completionTokens: 4, totalTokens: 14, cachedTokens: 0, cacheCreationTokens: 0, imageTokens: null,
  });
});

test('normalization preserves valid zeroes and parses integer strings before arithmetic', () => {
  assert.deepEqual(normalizeUsageTokens({ prompt_tokens: '12', completion_tokens: '3', cached_tokens: '2' }), {
    promptTokens: 12, completionTokens: 3, totalTokens: 15, cachedTokens: 2, cacheCreationTokens: 0, imageTokens: null,
  });
  assert.equal(normalizeUsageTokens({ prompt_tokens: 0, input_tokens: 40, cached_tokens: 0, prompt_tokens_details: { cached_tokens: 8 } }).promptTokens, 0);
  assert.equal(normalizeUsageTokens({ cached_tokens: 0, prompt_tokens_details: { cached_tokens: 8 } }).cachedTokens, 0);
  assert.equal(normalizeUsageTokens(null).totalTokens, 0);
});

test('Anthropic cache components are summed numerically and Gemini aliases remain supported', () => {
  assert.deepEqual(normalizeUsageTokens({ input_tokens: '10', cache_read_input_tokens: '20', cache_creation_input_tokens: '5', output_tokens: '2' }, 'anthropic'), {
    promptTokens: 35, completionTokens: 2, totalTokens: 37, cachedTokens: 20, cacheCreationTokens: 5, imageTokens: null,
  });
  assert.equal(normalizeUsageTokens({ input_tokens: '9', output_tokens: 1, cached_content_token_count: '4' }, 'gemini').totalTokens, 10);
});

test('image token snapshots accept a zero correction through any alias and ignore invalid updates', () => {
  const usage = {};
  mergeOpenAIUsageSnapshot(usage, { image_tokens: 8 });
  mergeOpenAIUsageSnapshot(usage, { input_tokens_details: { image_tokens: '0' } });
  mergeOpenAIUsageSnapshot(usage, { image_tokens: -1 });
  assert.equal(normalizeUsageTokens(usage).imageTokens, 0);
});

test('Gemini reasoning counts as output without a candidate count, but not twice with aggregate output', () => {
  assert.equal(normalizeUsageTokens({ promptTokenCount: '8', thoughtsTokenCount: '2' }, 'gemini').completionTokens, 2);
  assert.equal(normalizeUsageTokens({ completion_tokens: '3', thoughtsTokenCount: '2' }, 'gemini').completionTokens, 5);
  assert.equal(normalizeUsageTokens({ output_tokens: '5', thoughtsTokenCount: '2' }, 'gemini').completionTokens, 5);
  assert.throws(() => normalizeUsageTokens({ thoughtsTokenCount: -1 }, 'gemini'), /Invalid token count/);
});

test('malformed and out-of-range upstream counts are rejected rather than clamped', () => {
  for (const invalid of [-1, '-1', NaN, Infinity, -Infinity, 1.5, '1.5', '', ' ', '1e3', true, false, [], {}, 2147483648]) {
    assert.throws(() => normalizeUsageTokens({ prompt_tokens: invalid }), /Invalid token count/);
    assert.throws(() => normalizeUsageTokens({ output_tokens: invalid }, 'anthropic'), /Invalid token count/);
    assert.throws(() => normalizeUsageTokens({ cached_content_token_count: invalid }, 'gemini'), /Invalid token count/);
  }
  assert.throws(() => normalizeUsageTokens({ prompt_tokens: 2147483647, completion_tokens: 1 }), /totalTokens/);
  assert.throws(() => normalizeUsageTokens({ input_tokens: 2147483647, cache_read_input_tokens: 1 }, 'anthropic'), /promptTokens/);
});
