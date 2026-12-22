'use strict';

const { pool } = require('../models/database');
const { calculateCost } = require('./billing');
const { clientMetaFromReq } = require('./request-source');
const Logger = require('../logger');

// transactionClient, when supplied, is an exclusively held idle claim client.
// This function owns its short BEGIN/COMMIT/ROLLBACK, but never releases it.
function loadPluginHooks() {
  try {
    const hooks = require('../plugins/hooks');
    return hooks && typeof hooks.hasSubscribers === 'function' ? hooks : null;
  } catch (_) {
    return null;
  }
}

async function applyAgentBillingHooks(weightedTokens, pointsCost, modelConfig, requestType, userId) {
  const hooks = loadPluginHooks();
  if (!hooks) return { pointsCost, pluginMeta: null };
  const meta = {
    userId,
    model: modelConfig?.id || null,
    provider: modelConfig?.provider || null,
    requestType,
  };
  let adjustedCost = pointsCost;
  if (hooks.hasSubscribers('billing:calculate') && typeof hooks.apply === 'function') {
    try {
      const out = await hooks.apply('billing:calculate', { cost: pointsCost, ratio: 1, weightedTokens }, meta);
      const ratio = Number(out?.ratio);
      const cost = Number(out?.cost);
      if (Number.isFinite(cost) && cost >= 0) adjustedCost = cost;
      else if (Number.isFinite(ratio) && ratio >= 0) adjustedCost = Number(pointsCost) * ratio;
    } catch (error) {
      Logger.warn(`[Agent billing:calculate] 钩子异常: ${error.message}`);
    }
  }
  let pluginMeta = null;
  if (hooks.hasSubscribers('stats:record') && typeof hooks.applyStatsRecord === 'function') {
    try {
      const extra = await hooks.applyStatsRecord({}, meta);
      if (extra && typeof extra === 'object' && Object.keys(extra).length) pluginMeta = extra;
    } catch (error) {
      Logger.warn(`[Agent stats:record] 钩子异常: ${error.message}`);
    }
  }
  return { pointsCost: adjustedCost, pluginMeta };
}

async function recordAgentUsage({
  userId,
  modelConfig,
  requestType,
  promptTokens = 0,
  completionTokens = 0,
  cachedTokens = 0,
  req,
  identity = {},
  attempts,
  persist,
  requestBody = null,
  transactionClient,
  imageTokens: reportedImageTokens = null
}) {
  const billing = calculateCost(modelConfig || {}, {
    promptTokens,
    completionTokens,
    cachedTokens,
    imageTokens: reportedImageTokens
  }, requestBody);
  const { pointsCost: hookPointsCost, pluginMeta } = await applyAgentBillingHooks(
    billing.weightedTokens, billing.pointsCost, modelConfig, requestType, userId
  );
  const clientMeta = clientMetaFromReq(req || {});
  const client = transactionClient || await pool.connect();
  let inserted;
  let pointsToDeduct;
  try {
    await client.query('BEGIN');
    const { deductPoints } = require('./balance');
    const deducted = await deductPoints(userId, hookPointsCost, client, {
      weightedTokens: billing.weightedTokens,
      equivalentRequests: billing.equivalentRequests
    });
    if (deducted.code === 'USER_NOT_FOUND') throw new Error(deducted.error);
    if (!deducted.ok) throw Object.assign(new Error('积分扣除失败，请检查余额后重试'), { status: 402, billingFailure: true });
    pointsToDeduct = deducted.pointsToDeduct ?? 0;
    inserted = await client.query(
      `INSERT INTO usage_records (user_id, model_id, tokens_used, weighted_tokens, prompt_tokens, completion_tokens, cached_tokens, image_tokens, equivalent_requests, cost, request_type, provider_id, request_source, user_agent, plugin_meta, requested_model, resolved_model, response_model)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18) RETURNING id`,
      [userId, modelConfig.id, promptTokens + completionTokens, billing.weightedTokens,
        promptTokens, completionTokens, cachedTokens, billing.imageTokens, billing.equivalentRequests, pointsToDeduct, requestType, modelConfig.provider || null,
        clientMeta.requestSource, clientMeta.userAgent, pluginMeta, identity.requested_model ?? null,
        identity.resolved_model ?? null, identity.response_model ?? null]
    );
    // Image/thread persistence shares the debit transaction. Callbacks must
    // perform only database writes with this client, never network requests.
    if (persist) await persist(client);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { if (!transactionClient) client.release(); }
  try {
    const { linkUsage } = require('./quota-request-context');
    await linkUsage({ req, attempts, modelConfig, id: inserted.rows[0]?.id, points: pointsToDeduct,
      weightedTokens: billing.weightedTokens, imageTokens: billing.imageTokens });
  } catch (error) { logAgentError('usage capture after commit', error); }
  return pointsToDeduct;
}

async function assertHasBalance(userId) {
  const userResult = await pool.query('SELECT balance + refund_balance as total FROM users WHERE id = $1', [userId]);
  const totalBalance = parseFloat(userResult.rows[0]?.total || 0);
  if (totalBalance <= 0) {
    return { ok: false, status: 402, error: '余额不足，请先充值' };
  }
  return { ok: true };
}

function logAgentError(scope, err) {
  Logger.error(`[Blora Agent] ${scope}: ${err.message}`);
}

module.exports = { recordAgentUsage, assertHasBalance, logAgentError };
