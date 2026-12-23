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

async function reserveBillingBudget(meta = {}) {
  if (!pluginHooks.hasSubscribers('billing:reserve')) return { allowed: true, reservationId: null };
  try {
    const out = await pluginHooks.apply('billing:reserve', {
      allowed: true,
      status: 402,
      code: 'budget_exhausted',
      message: '',
      retryAfter: null,
      reservationId: null,
    }, meta);
    if (out?.allowed === false) {
      const status = Number.isInteger(out.status) && out.status >= 400 && out.status <= 599 ? out.status : 402;
      const retryAfter = Number.isFinite(Number(out.retryAfter)) && Number(out.retryAfter) >= 0 ? Math.ceil(Number(out.retryAfter)) : null;
      return {
        allowed: false,
        status,
        code: String(out.code || 'budget_exhausted').slice(0, 64),
        message: String(out.message || '预算不足，请求被插件拒绝').slice(0, 500),
        retryAfter,
      };
    }
    return { allowed: true, reservationId: out?.reservationId ? String(out.reservationId).slice(0, 200) : null };
  } catch (error) {
    Logger.warn(`[billing:reserve] 钩子异常: ${error.message}`);
    return { allowed: true, reservationId: null };
  }
}

async function settleBillingBudget(reservationId, meta = {}, actualCost = null) {
  if (!reservationId || !pluginHooks.hasSubscribers('billing:settle')) return;
  try {
    await pluginHooks.apply('billing:settle', {
      reservationId: String(reservationId),
      cost: Number.isFinite(Number(actualCost)) ? Number(actualCost) : null,
      status: 'settled',
    }, meta);
  } catch (error) {
    Logger.warn(`[billing:settle] 钩子异常: ${error.message}`);
  }
}

module.exports = { adjustBillingCost, reserveBillingBudget, settleBillingBudget };
