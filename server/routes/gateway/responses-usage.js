'use strict';

const Logger = require('../../logger');
const { calculateCost } = require('../../utils/billing');
const { withProviderMultiplier } = require('../../utils/provider-multiplier-rules');
const { recordUsageAndDeduct } = require('../../utils/balance');
const { clientIp } = require('../../utils/error-records');
const { redactMediaForStorage } = require('../../utils/media-redact');
const { recordQuotaData } = require('../../utils/quota-data');
const { USAGE_METRIC_COLUMNS, usageMetricPlaceholders, usageMetricValues } = require('../../utils/request-metrics');
const { clientMetaFromReq } = require('../../utils/request-source');
const { adjustBillingCost } = require('./billing-hook');
const { modelIdentityValues } = require('./identity');
const { buildUsagePluginMeta } = require('./providers');

function stringifyUsageJson(value) {
  // JSONB rejects NUL escapes. Preserve literal backslash-u0000 text by consuming escaped backslashes in pairs.
  return JSON.stringify(value)?.replace(/\\(?:\\|u0000)/g, escape => escape === '\\u0000' ? '\uFFFD' : escape);
}

async function writeResponsesUsage(req, { modelConfig, model, provider, input, result, liveCallStart, requestParams, signal }) {
  const { promptTokens = 0, completionTokens = 0, cachedTokens = 0, content, metrics } = result;
  const totalTokens = promptTokens + completionTokens;
  if (totalTokens <= 0 && !(requestParams && content)) return;

  const localModelId = modelConfig.id || model;
  const providerId = provider?.id || null;
  const { userId, teamId, keyId } = req.apiUser;
  const { weightedTokens, pointsCost, equivalentRequests, imageTokens } = calculateCost(withProviderMultiplier(modelConfig, provider), result, req.body);
  const adjustedPointsCost = await adjustBillingCost(weightedTokens, pointsCost, {
    userId, teamId, model: localModelId, provider: providerId, requestType: 'responses',
  });
  const pluginMeta = await buildUsagePluginMeta({
    userId, model: localModelId, provider: providerId, requestType: 'responses', apiKeyId: keyId,
  }, req.body.messages ?? req.body.input, req.body.system ?? req.body.instructions, req);
  const { requestSource, userAgent } = clientMetaFromReq(req);
  const latencyMs = liveCallStart == null ? null : Date.now() - liveCallStart;
  const usageResult = await recordUsageAndDeduct({ oauthActor: req.apiUser, usageQuery: `INSERT INTO usage_records (user_id, model_id, api_key_id, tokens_used, prompt_tokens, completion_tokens,
     cached_tokens, weighted_tokens, provider_id, request_type, messages, response, cost, latency_ms, ip_address, request_params, request_source, user_agent, plugin_meta, requested_model, resolved_model, response_model, ${USAGE_METRIC_COLUMNS})
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, ${usageMetricPlaceholders(23)}) RETURNING id`,
  usageValues: [userId, localModelId, keyId, totalTokens, promptTokens, completionTokens, cachedTokens, weightedTokens, providerId, 'responses',
    stringifyUsageJson(redactMediaForStorage(input)), content?.replace(/\u0000/g, '\uFFFD') || null, 0,
    latencyMs, clientIp(req), requestParams ? stringifyUsageJson(requestParams) : null, requestSource, userAgent,
    pluginMeta == null ? null : stringifyUsageJson(pluginMeta), ...modelIdentityValues(req), ...usageMetricValues(metrics)],
  userId, weightedTokens, equivalentRequests, imageTokens, pointsCost: adjustedPointsCost, signal });
  if (!usageResult.ok) throw new Error(usageResult.error || '用量记录与扣款失败');
  return { usageResult, userId, localModelId, totalTokens, weightedTokens };
}

async function persistResponsesUsage(req, usage) {
  const signal = req._requestLifecycle?.signal;
  signal?.throwIfAborted();
  let committed;
  try {
    committed = await writeResponsesUsage(req, { ...usage, signal });
  } catch (error) {
    signal?.throwIfAborted();
    throw Object.assign(new Error('Billing failed; request was not charged.', { cause: error }), { billingFailure: true });
  }
  if (committed) {
    const { usageResult, userId, localModelId, totalTokens, weightedTokens } = committed;
    req._usageRecordId = usageResult.id || null;
    try {
      const routeTrace = require('../../utils/gateway-route-trace');
      routeTrace.attachRouteUsage(req, usageResult.id);
      routeTrace.setRouteOutcome(req, { status: 'success', selectedModel: localModelId, providerId: req._upstreamAttemptContext?.quotaModel?.provider || null, usageRecordId: usageResult.id });
      void require('../../utils/api-key-governance').settleGovernanceForRequest(req).catch(() => {});
    } catch (_) {}
    try {
      recordQuotaData(userId, localModelId, totalTokens, weightedTokens, usageResult.pointsToDeduct);
    } catch (error) {
      Logger.error('[Responses] 已结算用量的配额更新失败:', error);
    }
  }
  signal?.throwIfAborted();
}

module.exports = { persistResponsesUsage };
