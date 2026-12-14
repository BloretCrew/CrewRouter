'use strict';

const { calculateCost } = require('./billing');
const { MONEY_FACTOR, moneyMicrosToString, toMoneyMicros } = require('./money');

function attemptWeight(attempt, modelConfig) {
  const usage = attempt.metadata;
  if (usage.usage_quality !== 'actual' && usage.weighted_tokens == null) return null;
  if (usage.weighted_tokens != null && Number.isFinite(Number(usage.weighted_tokens))) return Number(usage.weighted_tokens);
  if (typeof attempt.billingWeight === 'function') return attempt.billingWeight(usage);
  return calculateCost(attempt.modelConfig || modelConfig || {}, {
    promptTokens: usage.input_tokens || 0,
    completionTokens: usage.output_tokens || 0,
    cachedTokens: usage.cache_read_tokens || 0,
    imageTokens: usage.image_tokens,
  }).weightedTokens;
}

function weightedShares(observed, weightedTokens) {
  const known = observed.map(weight => weight == null ? null : toMoneyMicros(weight));
  let knownTotal = 0n;
  let unknownCount = 0;
  for (const weight of known) {
    if (weight == null) unknownCount++;
    else knownTotal += weight;
  }
  const remainder = unknownCount ? toMoneyMicros(weightedTokens) - knownTotal : 0n;
  const residual = remainder > 0n ? remainder : 0n;
  const denominator = BigInt(unknownCount || 1);
  return {
    estimatedWeight: Number(residual) / Number(denominator * MONEY_FACTOR),
    shares: known.map(weight => weight == null ? residual : weight * denominator),
  };
}

function allocateUsage(attempts, { id, points, weightedTokens, imageTokens, attemptWeights, modelConfig }) {
  if (!attempts.length) return [];
  if (attempts.length === 1 && !attemptWeights) {
    const [attempt] = attempts;
    const weight = weightedTokens;
    const allocation = { usage_record_id: id };
    if (points != null) allocation.points = points;
    if (weight != null) allocation.weighted_tokens = weight;
    if (imageTokens != null) allocation.image_tokens = imageTokens;
    if (attempt.metadata.usage_quality !== 'actual' && (points != null || weight != null)) {
      allocation.usage_quality = 'estimated';
    }
    return [allocation];
  }

  const observed = attempts.map(attempt => attemptWeights?.get(attempt) ?? attemptWeight(attempt, modelConfig));
  const imageWeights = attempts.map(attempt => {
    const value = attempt.metadata.image_tokens;
    return Number.isFinite(Number(value)) && value !== null && value !== '' ? Number(value) : null;
  });
  const { estimatedWeight, shares } = weightedShares(observed, weightedTokens);
  const pointMicros = points == null ? null : toMoneyMicros(points);
  const totalShares = shares.reduce((sum, share) => sum + share, 0n);
  const committedShares = attemptWeights ? toMoneyMicros(weightedTokens) : 0n;
  const billableShares = committedShares > totalShares ? committedShares : totalShares;
  const splitEvenly = pointMicros !== null && billableShares <= 0n;
  const divisor = splitEvenly ? BigInt(attempts.length) : billableShares;
  let cumulativeShares = 0n;
  let assignedPoints = 0n;
  return observed.map((weight, index) => {
    const allocation = { usage_record_id: id, weighted_tokens: weight ?? estimatedWeight };
    if (imageTokens != null) allocation.image_tokens = imageWeights[index] ?? 0;
    if (attempts[index].metadata.usage_quality !== 'actual' || splitEvenly) allocation.usage_quality = 'estimated';
    if (pointMicros !== null) {
      cumulativeShares += splitEvenly ? 1n : shares[index];
      const cumulativePoints = pointMicros * cumulativeShares / divisor;
      allocation.points = moneyMicrosToString(cumulativePoints - assignedPoints);
      assignedPoints = cumulativePoints;
    }
    return allocation;
  });
}

module.exports = { allocateUsage };
