'use strict';

const Logger = require('../../logger');
const pluginHooks = require('../../plugins/hooks');

async function adjustBillingCost(weightedTokens, pointsCost, meta) {
  if (!pluginHooks.hasSubscribers('billing:calculate')) return pointsCost;
  try {
    const out = await pluginHooks.apply('billing:calculate', { cost: pointsCost, ratio: 1, weightedTokens }, meta);
    let ratio = Number(out?.ratio);
    if (!Number.isFinite(ratio) || ratio < 0) ratio = 1;
    const cost = Number(out?.cost);
    if (Number.isFinite(cost) && cost >= 0) return cost;
    return Number(pointsCost) * ratio;
  } catch (err) {
    Logger.warn(`[billing:calculate] 钩子异常: ${err.message}`);
    return pointsCost;
  }
}

module.exports = { adjustBillingCost };
