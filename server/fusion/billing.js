'use strict';

const { calculateCost } = require('../utils/billing');

const billingModel = Symbol('fusionBillingModel');
const billingAttempt = Symbol('fusionBillingAttempt');
const billingAttemptWeights = Symbol('fusionBillingAttemptWeights');

function summarizeFusionUsage(panelResults, judgeResult, finalResult) {
  let promptTokens = 0;
  let completionTokens = 0;
  let weightedTokens = 0;
  const attemptWeights = new Map();
  const stages = [...panelResults.filter(result => result.success), judgeResult, finalResult];
  for (const stage of stages) {
    const usage = stage?.usage;
    if (!usage) continue;
    promptTokens += usage.promptTokens || 0;
    completionTokens += usage.completionTokens || 0;
    const stageWeight = stage[billingModel] ? calculateCost(stage[billingModel], usage).weightedTokens : 0;
    weightedTokens += stageWeight;
    const attempt = stage[billingAttempt];
    if (attempt?.ended && attempt.metadata.status === 'success') {
      attemptWeights.set(attempt, (attemptWeights.get(attempt) ?? 0) + stageWeight);
    }
  }
  return { promptTokens, completionTokens, weightedTokens, totalTokens: promptTokens + completionTokens, [billingAttemptWeights]: attemptWeights };
}

module.exports = { billingModel, billingAttempt, billingAttemptWeights, summarizeFusionUsage };
