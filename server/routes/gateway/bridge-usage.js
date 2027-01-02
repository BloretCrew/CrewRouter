'use strict';
const routeTrace = require('../../utils/gateway-route-trace');

// 网关实现：estimateBridgePromptTokens, sendBridgeError, recordBridgeUsage, runBridgeModelQueue

const { pool } = require('../../models/database');
const Logger = require('../../logger');
const { calculateCost } = require('../../utils/billing');
const { withProviderMultiplier } = require('../../utils/provider-multiplier-rules');
const { recordQuotaData } = require('../../utils/quota-data');
const { recordModelCall } = require('../../utils/model-uptime');
const { recordLiveCallTest } = require('../../utils/model-test');
const { captureCallError: captureRawCallError, clientIp } = require('../../utils/error-records');
const {
  clientMetaFromReq,
  isHarnessSource,
  normalizeRequestSource,
} = require('../../utils/request-source');
const { canConsumePoints } = require('../../utils/points-deduct');
const { recordUsageAndDeduct } = require('../../utils/balance');
const { canRetryUpstreamError } = require('../../utils/upstream-retry-policy');
const googleError = require('../../utils/google-error');
const {
  USAGE_METRIC_COLUMNS,
  getRequestMetrics,
  markActiveFirstByte,
  markActiveToken,
  usageMetricPlaceholders,
  usageMetricValues,
  forwardUpstreamHeaders,
} = require('../../utils/request-metrics');
const { redactMediaForStorage } = require('../../utils/media-redact');

const { adjustBillingCost } = require('./billing-hook');
const { clientErrorBody } = require('./formats-ir');
const { captureCallError, modelIdentityValues } = require('./identity');
const { runWithEndpointFallback } = require('./key-fallback');
const { getAuthorizedModelIds, resolveModelQueueForRequest, recordRequestModelBindingUse, markSessionFailureForQueue } = require('./model-queue');
const { resolveRequestModelQueue } = require('./model-resolution');
const { buildUsagePluginMeta, getModelConfig, getProviderForRequest } = require('./providers');
const { proxyViaBridge } = require('./proxy-bridge');
const { createModelRateLimitCheck, checkPluginRateLimit } = require('./rate-limit');
const { isProxyErrorResult, isUpstreamTimeoutError } = require('./upstream');

// ========== Gemini / Interactions 入站协议 ==========
function estimateBridgePromptTokens(body) {
  const text = JSON.stringify(body || {});
  let ascii = 0;
  let nonAscii = 0;
  for (const char of text) {
    if (char.charCodeAt(0) < 128) ascii += 1;
    else nonAscii += 1;
  }
  return Math.max(1, Math.ceil(ascii / 4 + nonAscii));
}

function sendBridgeError(res, clientDialect, status, message, options = {}) {
  if (res.headersSent) {
    try { res.destroy(); } catch { /* ignore */ }
    return;
  }
  if (clientDialect === 'gemini') {
    return googleError.sendGoogleError(res, status, message, options);
  }
  if (clientDialect === 'interactions') {
    return res.status(status).json({
      error: {
        code: options.code || (status === 429 ? 'rate_limit' : (status === 404 ? 'not_found' : 'invalid_request')),
        message
      }
    });
  }
  return res.status(status).json(clientErrorBody(clientDialect, status, message, options));
}

async function recordBridgeUsage(req, { modelConfig, provider, queueModelId, result, requestType, latencyMs, requestBody }) {
  const totalTokens = (result.promptTokens || 0) + (result.completionTokens || 0);
  let weightedTokens = 0;
  let equivalentRequests = 0;
  let imageTokens = 0;
  let pointsCost = 0;
  if (totalTokens > 0) {
    const calculated = calculateCost(withProviderMultiplier(modelConfig, provider), result, requestBody || req.body);
    weightedTokens = calculated.weightedTokens;
    equivalentRequests = calculated.equivalentRequests;
    imageTokens = calculated.imageTokens;
    pointsCost = calculated.pointsCost;
  }
  if (pointsCost <= 0 && totalTokens <= 0) return;
  try {
    const adjustedPointsCost = await adjustBillingCost(weightedTokens, pointsCost, {
      userId: req.apiUser.userId,
      teamId: req.apiUser.teamId,
      model: modelConfig.id || queueModelId,
      provider: provider?.id || null,
      requestType
    });
    const pluginMeta = await buildUsagePluginMeta({
      userId: req.apiUser.userId,
      model: modelConfig.id || queueModelId,
      provider: provider?.id || null,
      requestType,
      apiKeyId: req.apiUser.keyId
    }, requestBody?.contents ?? requestBody?.input ?? requestBody, requestBody?.systemInstruction ?? requestBody?.system_instruction, req);
    const localModelId = modelConfig.id || queueModelId;
    const usageResult = await recordUsageAndDeduct({ oauthActor: req.apiUser,
      pool,
      usageQuery: `INSERT INTO usage_records (user_id, model_id, api_key_id, tokens_used, prompt_tokens, completion_tokens,
         cached_tokens, weighted_tokens, provider_id, request_type, messages, response, cost, latency_ms, ip_address, request_source, user_agent, plugin_meta, requested_model, resolved_model, response_model, ${USAGE_METRIC_COLUMNS})
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, ${usageMetricPlaceholders(22)}) RETURNING id`, usageValues: [
        req.apiUser.userId, localModelId, req.apiUser.keyId, totalTokens,
        result.promptTokens || 0, result.completionTokens || 0,
        result.cachedTokens || 0, weightedTokens,
        provider?.id || null, requestType,
        JSON.stringify(redactMediaForStorage(requestBody?.contents ?? requestBody?.input ?? null)),
        result.content || null, 0,
        latencyMs, clientIp(req), clientMetaFromReq(req).requestSource, clientMetaFromReq(req).userAgent,
        pluginMeta, ...modelIdentityValues(req), ...usageMetricValues(result.metrics)], userId: req.apiUser.userId,
      weightedTokens, equivalentRequests, imageTokens,
      pointsCost: adjustedPointsCost });
    if (!usageResult.ok) throw new Error(usageResult.error || '用量记录与扣款失败');
    req._usageRecordId = usageResult.id || null;
    routeTrace.attachRouteUsage(req, usageResult.id);
    routeTrace.setRouteOutcome(req, { status: 'success', selectedModel: localModelId, providerId: provider?.id || null, usageRecordId: usageResult.id, ttftMs: result?.metrics?.ttftMs });
    void require('../../utils/api-key-governance').settleGovernanceForRequest(req).catch(() => {});
    recordQuotaData(req.apiUser.userId, localModelId, totalTokens, weightedTokens, usageResult.pointsToDeduct);
  } catch (error) {
    Logger.error(`[Bridge/${requestType}] 用量记录错误:`, error);
    if (error.billingFailure) throw error;
  }
}

async function runBridgeModelQueue({
  req, res, sourceDialect, clientDialect, body, stream, clientAlt, clientResponseId,
  requestType, upstreamAction, onSuccess
}) {
  const resolved = await resolveRequestModelQueue({ ...req, body: body || req.body }, req.apiUser, { requestType: 'bridge' });
  req._routingMeta = resolved.routing || null;
  const modelQueue = resolved.queue;
  routeTrace.setRouteModelQueue(req, modelQueue, {
    requestedModel: req._requestedModel,
    requestType,
    bindingSource: resolved.routing?.binding_source || null,
    boundModel: resolved.routing?.bound_model || null,
  });
  if (req.policyDecision?.modelQueueOverride?.length) {
    const policyAllowed = await getAuthorizedModelIds(req.apiUser.userId, modelQueue);
    if (modelQueue.some(id => !policyAllowed.has(id))) {
      routeTrace.recordLocalAttempt(req, { stage: 'model', status: 'rejected', httpStatus: 403, errorCode: 'model_access_denied', errorMessage: 'One or more policy-selected models are no longer authorized.', retryable: false });
      sendBridgeError(res, clientDialect, 403, 'One or more policy-selected models are no longer authorized.', { reason: 'PERMISSION_DENIED', code: 'model_access_denied' });
      return null;
    }
  }
  if (resolved.mappingDenied) {
    routeTrace.recordLocalAttempt(req, { stage: 'model', status: 'rejected', httpStatus: 403, errorCode: 'model_access_denied', errorMessage: `Mapped target for request model '${resolved.requestModelName}' is no longer authorized.`, retryable: false });
    sendBridgeError(res, clientDialect, 403, `Mapped target for request model '${resolved.requestModelName}' is no longer authorized.`, { reason: 'PERMISSION_DENIED', code: 'model_access_denied' });
    return null;
  }
  if (req.apiUser.modelAuthorization?.deniedModelIds?.length) {
    routeTrace.recordLocalAttempt(req, { stage: 'model', status: 'rejected', httpStatus: 403, errorCode: 'model_access_denied', errorMessage: 'One or more API Key model bindings are no longer authorized.', retryable: false });
    sendBridgeError(res, clientDialect, 403, 'One or more API Key model bindings are no longer authorized.', {
      reason: 'PERMISSION_DENIED'
    });
    return null;
  }
  if (!modelQueue.length) {
    routeTrace.recordLocalAttempt(req, { stage: 'model', status: 'rejected', httpStatus: 400, errorCode: 'no_model_selected', errorMessage: 'No model selected.', retryable: false });
    sendBridgeError(res, clientDialect, 400, 'No model selected. Please select a model from the model library first.', {
      reason: 'INVALID_ARGUMENT'
    });
    return null;
  }
  const checkModelRateLimit = createModelRateLimitCheck(req, () => estimateBridgePromptTokens(body));
  let lastError = null;

  for (let i = 0; i < modelQueue.length; i += 1) {
    req._upstreamAttemptContext.modelIdentity = null;
    req._upstreamAttemptContext.quotaModel = null;
    const queueModelId = modelQueue[i];
    const hasMore = i < modelQueue.length - 1;
    const modelConfig = await getModelConfig(queueModelId, req.apiUser.userId);
    if (!modelConfig) {
      lastError = { status: 404, message: `Model '${queueModelId}' not found` };
      routeTrace.recordLocalAttempt(req, { stage: 'model', modelId: queueModelId, status: 'failed', httpStatus: 404, errorCode: 'model_not_found', errorMessage: lastError.message, retryable: false });
      if (hasMore) continue;
      break;
    }
    const upstreamModel = modelConfig.upstream_model_id || modelConfig.id;
    const rateLimited = checkModelRateLimit(modelConfig, upstreamModel);
    if (rateLimited) {
      routeTrace.recordLocalAttempt(req, { stage: 'model', modelId: modelConfig.id || queueModelId, upstreamModel, providerId: modelConfig.provider, status: 'rejected', httpStatus: 429, errorClass: 'rate_limited', errorCode: 'rate_limit_exceeded', errorMessage: rateLimited, retryable: false });
      sendBridgeError(res, clientDialect, 429, rateLimited, { reason: 'RESOURCE_EXHAUSTED' });
      return null;
    }
    const pluginRateLimited = await checkPluginRateLimit(req, modelConfig, upstreamModel);
    if (pluginRateLimited) {
      if (pluginRateLimited.retryAfter !== null) res.setHeader('Retry-After', String(pluginRateLimited.retryAfter));
      sendBridgeError(res, clientDialect, pluginRateLimited.status, pluginRateLimited.reason, { reason: 'RESOURCE_EXHAUSTED' });
      return null;
    }
    const provider = await getProviderForRequest(modelConfig.provider);
    if (!provider) {
      lastError = { status: 500, message: 'Provider not configured' };
      routeTrace.recordLocalAttempt(req, { stage: 'model', modelId: modelConfig.id || queueModelId, upstreamModel, providerId: modelConfig.provider, status: 'failed', httpStatus: 500, errorCode: 'provider_not_configured', errorMessage: 'Provider not configured', retryable: true });
      if (hasMore) continue;
      break;
    }

    req._upstreamAttemptContext.quotaModel = modelConfig;
    req.apiUser._inputPrice = modelConfig.input_price_per_1k_tokens || 0;
    req.apiUser._outputPrice = modelConfig.output_price_per_1k_tokens || 0;
    recordRequestModelBindingUse(req.apiUser, resolved);
    const liveCallStart = Date.now();
    try {
      const result = await runWithEndpointFallback(
        provider, req, res, hasMore, clientDialect === 'interactions' ? 'interactions' : clientDialect,
        async (pwk, keyOpts) => proxyViaBridge({
          provider: pwk,
          model: upstreamModel,
          body,
          sourceDialect,
          clientDialect,
          stream,
          res,
          req,
          options: {
            suppressErrorResponse: keyOpts.suppressErrorResponse,
            hasMoreEndpoints: keyOpts.hasMoreEndpoints,
            clientAlt,
            clientResponseId,
            requestType,
            upstreamAction,
            injectPrompt: req.apiUser?.injectPrompt || ''
          }
        })
      );

      if (isProxyErrorResult(result)) {
        lastError = { status: result.status, body: result.body, retryable: result.retryable };
        routeTrace.setRouteOutcome(req, { status: 'failed', httpStatus: result.status, selectedModel: queueModelId, providerId: provider?.id || null, errorCode: routeTrace.errorCodeFromBody(result.body), errorMessage: routeTrace.errorMessageFromBody(result.body) });
        if (hasMore && result.retryable && !res.headersSent) {
          markSessionFailureForQueue(req, resolved, queueModelId);
          Logger.warn(`[Bridge/${requestType}] 队列回退 attempt=${i + 1}/${modelQueue.length} model=${queueModelId} status=${result.status}`);
          continue;
        }
        break;
      }
      if (!result) {
        if (res.headersSent) return null;
        lastError = { status: 502, message: 'upstream_error' };
        if (hasMore) continue;
        break;
      }

      recordModelCall(modelConfig.id || queueModelId, true);
      recordLiveCallTest(modelConfig.id || queueModelId, {
        ok: true,
        latency_ms: Date.now() - liveCallStart,
        promptTokens: result.promptTokens,
        completionTokens: result.completionTokens
      });
      await recordBridgeUsage(req, {
        modelConfig,
        provider,
        queueModelId,
        result,
        requestType,
        latencyMs: Date.now() - liveCallStart,
        requestBody: body
      });
      if (onSuccess) await onSuccess({ result, modelConfig, provider, upstreamModel, queueModelId });
      return result;
    } catch (error) {
      const status = Number.isInteger(error?.status)
        ? error.status
        : (isUpstreamTimeoutError(error) ? 504 : 502);
      lastError = { status, message: error.message || 'upstream_error', error };
      routeTrace.setRouteOutcome(req, { status: 'failed', httpStatus: status, selectedModel: queueModelId, providerId: provider?.id || null, errorCode: error?.code || null, errorMessage: error?.message || 'upstream_error' });
      recordModelCall(modelConfig.id || queueModelId, false);
      captureCallError(req, {
        modelId: modelConfig.id || queueModelId,
        providerId: provider.id,
        requestType,
        status,
        error,
        latencyMs: Date.now() - liveCallStart,
        isFinal: !hasMore
      });
      if (res.headersSent) return null;
      if (hasMore && canRetryUpstreamError(error, req._upstreamAttemptContext)) {
        markSessionFailureForQueue(req, resolved, queueModelId);
        Logger.warn(`[Bridge/${requestType}] 队列回退 attempt=${i + 1}/${modelQueue.length} model=${queueModelId} reason=exception`);
        continue;
      }
      break;
    }
  }

  if (lastError && !res.headersSent) {
    const status = lastError.status || 502;
    if (lastError.body) return res.status(status).json(lastError.body);
    const message = lastError.message || 'Upstream request failed';
    sendBridgeError(res, clientDialect, status, message, { reason: lastError.error?.code });
  }
  return null;
}

module.exports = {
  estimateBridgePromptTokens,
  sendBridgeError,
  recordBridgeUsage,
  runBridgeModelQueue,
};
