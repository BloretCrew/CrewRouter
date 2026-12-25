'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { calculateCost, normalizeCacheMultiplier } = require('../utils/billing');
const { computeExpectedMultiplier } = require('../utils/expected-multiplier');

test('cache_multiplier weights cached input tokens', () => {
  const result = calculateCost(
    { model_multiplier: 1, cache_multiplier: 0.25 },
    { promptTokens: 1000, completionTokens: 500, cachedTokens: 400 }
  );
  // 600 未缓存 + 400×0.25 缓存 + 500 输出 = 1200
  assert.equal(result.weightedTokens, 1200);
  assert.equal(result.breakdown.cacheMultiplier, 0.25);
});

test('missing or invalid cache_multiplier defaults to standard rate (no discount)', () => {
  const standard = calculateCost(
    { model_multiplier: 1, cache_multiplier: 1 },
    { promptTokens: 1000, completionTokens: 100, cachedTokens: 400 }
  );
  assert.equal(standard.weightedTokens, 1100);

  for (const value of [undefined, null, '', 'bad', Number.NaN, -0.5]) {
    const result = calculateCost(
      { model_multiplier: 1, cache_multiplier: value },
      { promptTokens: 1000, completionTokens: 100, cachedTokens: 400 }
    );
    assert.equal(result.weightedTokens, standard.weightedTokens, `cache_multiplier=${value}`);
    assert.equal(result.breakdown.cacheMultiplier, 1, `cache_multiplier=${value}`);
  }
  // 超过 1 的值 clamp 为 1（缓存不再打折）
  const clampedHigh = calculateCost(
    { model_multiplier: 1, cache_multiplier: 1.5 },
    { promptTokens: 1000, completionTokens: 100, cachedTokens: 400 }
  );
  assert.equal(clampedHigh.breakdown.cacheMultiplier, 1);
  assert.equal(clampedHigh.weightedTokens, 1100);
  // 默认即标准倍率：缓存命中与未命中同价
  const noOption = calculateCost(
    { model_multiplier: 1 },
    { promptTokens: 1000, completionTokens: 100, cachedTokens: 400 }
  );
  assert.equal(noOption.weightedTokens, 1100);
});

test('cache_multiplier 0 makes cached input free, 1 removes the discount', () => {
  const free = calculateCost(
    { model_multiplier: 1, cache_multiplier: 0 },
    { promptTokens: 1000, completionTokens: 0, cachedTokens: 400 }
  );
  assert.equal(free.weightedTokens, 600);

  const full = calculateCost(
    { model_multiplier: 1, cache_multiplier: 1 },
    { promptTokens: 1000, completionTokens: 0, cachedTokens: 400 }
  );
  assert.equal(full.weightedTokens, 1000);
});

test('zero model multiplier stays unlimited regardless of cache_multiplier', () => {
  const result = calculateCost(
    { model_multiplier: 0, cache_multiplier: 0.5 },
    { promptTokens: 1000, completionTokens: 100, cachedTokens: 400 }
  );
  assert.equal(result.weightedTokens, 0);
  assert.equal(result.pointsCost, 0);
});

test('normalizeCacheMultiplier clamps and defaults', () => {
  assert.equal(normalizeCacheMultiplier(undefined), 1);
  assert.equal(normalizeCacheMultiplier(''), 1);
  assert.equal(normalizeCacheMultiplier('0.25'), 0.25);
  assert.equal(normalizeCacheMultiplier(0), 0);
  assert.equal(normalizeCacheMultiplier(0.1), 0.1);
  assert.equal(normalizeCacheMultiplier(1), 1);
  assert.equal(normalizeCacheMultiplier(2), 1);
  assert.equal(normalizeCacheMultiplier(-1), 1);
});

test('expected multiplier equals billing multiplier without double cache discount', () => {
  const noData = computeExpectedMultiplier(1.5, 0.1, undefined);
  assert.equal(noData.expected, 1.5);

  const defaultCache = computeExpectedMultiplier(1.5, undefined, 0.6);
  assert.equal(defaultCache.cache, 1);
  assert.equal(defaultCache.expected, 1.5);

  const halfHits = computeExpectedMultiplier(1, 0.1, 0.5);
  assert.equal(halfHits.expected, 1);
  assert.equal(halfHits.rate, 0.5, '命中率仍作为参考信息保留');

  const freeCache = computeExpectedMultiplier(2, 0, 0.5);
  assert.equal(freeCache.expected, 2, '不再对计费倍率二次乘缓存折扣');

  const unlimited = computeExpectedMultiplier(0, 0.1, 0.8);
  assert.equal(unlimited.expected, 0);

  const clamped = computeExpectedMultiplier(1, 0.1, 1.7);
  assert.equal(clamped.rate, 1);
  assert.equal(clamped.expected, 1);
});
