'use strict';

const { calculateCost } = require('../utils/billing');

const billingModel = Symbol('fusionBillingModel');
const billingAttempt = Symbol('fusionBillingAttempt');

function summarizeFusionUsage(panelResults, judgeResult, finalResult) {
  let promptTokens = 0;
  let completionTokens = 0;
  let weightedTokens = 0;
  const quotaAttempts = [];
  const stages = [...panelResults.filter(result => result.success), judgeResult, finalResult];
  for (const stage of stages) {
    const usage = stage?.usage;
    if (!usage) continue;
    promptTokens += usage.promptTokens || 0;
    completionTokens += usage.completionTokens || 0;
    if (stage[billingModel]) weightedTokens += calculateCost(stage[billingModel], usage).weightedTokens;
    const attempt = stage[billingAttempt];
    if (attempt?.ended && attempt.metadata.status === 'success') quotaAttempts.push(attempt);
  }
  return { promptTokens, completionTokens, weightedTokens, totalTokens: promptTokens + completionTokens, [billingAttempt]: quotaAttempts };
}

module.exports = { billingModel, billingAttempt, summarizeFusionUsage };
