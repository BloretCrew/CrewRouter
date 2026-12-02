'use strict';

const { calculateCost } = require('./billing');
const { moneyMicrosToString, toMoneyMicros } = require('./money');

function attemptWeight(attempt, modelConfig) {
  const usage = attempt.metadata;
  if (usage.usage_quality !== 'actual') return null;
  return calculateCost(attempt.modelConfig || modelConfig || {}, {
    promptTokens: usage.input_tokens || 0,
    completionTokens: usage.output_tokens || 0,
    cachedTokens: usage.cache_read_tokens || 0,
    imageTokens: usage.image_tokens,
  }).weightedTokens;
}

function allocateUsage(attempts, { id, points, weightedTokens, attemptWeights, modelConfig }) {
  if (!attempts.length) return [];
  if (attempts.length === 1) {
    const [attempt] = attempts;
    const weight = attemptWeights?.get(attempt) ?? weightedTokens;
    const allocation = { usage_record_id: id };
    if (points != null) allocation.points = points;
    if (weight != null) allocation.weighted_tokens = weight;
    if (attempt.metadata.usage_quality !== 'actual' && (points != null || weight != null)) {
      allocation.usage_quality = 'estimated';
    }
    return [allocation];
  }

  const observed = attempts.map(attempt => attemptWeights?.get(attempt) ?? attemptWeight(attempt, modelConfig));
  let knownWeight = 0;
  let unknownCount = 0;
  for (const weight of observed) {
    if (weight == null) unknownCount++;
    else knownWeight += weight;
  }
  const estimatedWeight = unknownCount ? Math.max(Number(weightedTokens || 0) - knownWeight, 0) / unknownCount : 0;
  const weights = observed.map(weight => weight ?? estimatedWeight);
  const pointMicros = points == null ? null : toMoneyMicros(points);
  const shares = pointMicros == null ? null : weights.map(weight => BigInt(Math.round(weight * 1000000)));
  const totalShares = shares?.reduce((sum, share) => sum + share, 0n) ?? 0n;
  const splitEvenly = shares !== null && totalShares <= 0n;
  const divisor = splitEvenly ? BigInt(attempts.length) : totalShares;
  let cumulativeShares = 0n;
  let assignedPoints = 0n;
  return weights.map((weight, index) => {
    const allocation = { usage_record_id: id, weighted_tokens: weight };
    if (attempts[index].metadata.usage_quality !== 'actual' || splitEvenly) allocation.usage_quality = 'estimated';
    if (shares) {
      cumulativeShares += splitEvenly ? 1n : shares[index];
      const cumulativePoints = pointMicros * cumulativeShares / divisor;
      allocation.points = moneyMicrosToString(cumulativePoints - assignedPoints);
      assignedPoints = cumulativePoints;
    }
    return allocation;
  });
}

module.exports = { allocateUsage };
