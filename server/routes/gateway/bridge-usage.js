'use strict';

// 网关实现：estimateBridgePromptTokens, sendBridgeError, checkBridgeRateLimits, recordBridgeUsage, runBridgeModelQueue

const { pool } = require('../../models/database');
const Logger = require('../../logger');
const { calculateCost } = require('../../utils/billing');
const { recordQuotaData } = require('../../utils/quota-data');
const { recordModelCall } = require('../../utils/model-uptime');
const { recordLiveCallTest } = require('../../utils/model-test');
const { captureCallError: captureRawCallError, clientIp } = require('../../utils/error-records');
const {
  clientMetaFromReq,
  isHarnessSource,
  normalizeRequestSource,
} = require('../../utils/request-source');
const { canConsumePoints, calculatePointsToDeduct } = require('../../utils/points-deduct');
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

const { clientErrorBody } = require('./formats-ir');
const { captureCallError, modelIdentityValues } = require('./identity');
const { runWithEndpointFallback } = require('./key-fallback');
const { adjustBillingCost, checkRateLimit, effectiveRateLimit } = require('./limits');
const { getAuthorizedModelIds, resolveModelQueueForRequest } = require('./model-queue');
const { buildUsagePluginMeta, getModelConfig, getProviderForRequest } = require('./providers');
const { proxyViaBridge } = require('./proxy-bridge');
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

function checkBridgeRateLimits(req, modelConfig, upstreamModel, estimatedTokens) {
  const modelRpm = modelConfig.rate_limit_rpm || 0;
  const modelTpm = modelConfig.rate_limit_tpm || 0;
  const policyRateLimits = req.policyRateLimits || {};
  const userRpm = effectiveRateLimit(req.apiUser.userRateLimitRpm, policyRateLimits.rpm);
  const userTpm = effectiveRateLimit(req.apiUser.userRateLimitTpm, policyRateLimits.tpm);
  const effectiveRpm = (modelRpm > 0 && userRpm > 0) ? Math.min(modelRpm, userRpm) : (modelRpm || userRpm);
  const effectiveTpm = (modelTpm > 0 && userTpm > 0) ? Math.min(modelTpm, userTpm) : (modelTpm || userTpm);
  if (effectiveRpm > 0) {
    const check = checkRateLimit(`rpm:${req.apiUser.userId}:${upstreamModel}`, effectiveRpm, 0, 0);
    if (check.limited) return check.reason;
  }
  if (effectiveTpm > 0) {
    const check = checkRateLimit(`tpm:${req.apiUser.userId}:${upstreamModel}`, 0, effectiveTpm, Math.ceil(estimatedTokens));
    if (check.limited) return check.reason;
  }
  return null;
}

async function recordBridgeUsage(req, { modelConfig, provider, queueModelId, result, requestType, latencyMs, requestBody }) {
  const totalTokens = (result.promptTokens || 0) + (result.completionTokens || 0);
  let weightedTokens = 0;
  let pointsCost = 0;
  if (totalTokens > 0) {
    const calculated = calculateCost(modelConfig, result, req.body);
    weightedTokens = calculated.weightedTokens;
    pointsCost = calculated.pointsCost;
  }
  if (pointsCost <= 0 && totalTokens <= 0) return;
  try {
    const pointsToDeduct = await adjustBillingCost(weightedTokens, pointsCost, {
      userId: req.apiUser.userId,
      teamId: req.apiUser.teamId,
      model: modelConfig.id || queueModelId,
      provider: provider?.id || null,
      requestType
    });
    const realDeduct = await calculatePointsToDeduct({
      userId: req.apiUser.userId,
      teamId: req.apiUser.teamId,
      weightedTokens,
      pointsCost: pointsToDeduct
    });
    const pluginMeta = await buildUsagePluginMeta({
      userId: req.apiUser.userId,
      model: modelConfig.id || queueModelId,
      provider: provider?.id || null,
      requestType,
      apiKeyId: req.apiUser.keyId
    }, requestBody?.contents ?? requestBody?.input ?? requestBody, requestBody?.systemInstruction ?? requestBody?.system_instruction, req);
    const localModelId = modelConfig.id || queueModelId;
    const usageResult = await recordUsageAndDeduct({
      pool,
      usageQuery: `INSERT INTO usage_records (user_id, model_id, api_key_id, tokens_used, prompt_tokens, completion_tokens,
         cached_tokens, weighted_tokens, provider_id, request_type, messages, response, cost, latency_ms, ip_address, request_source, user_agent, plugin_meta, requested_model, resolved_model, response_model, ${USAGE_METRIC_COLUMNS})
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, ${usageMetricPlaceholders(22)}) RETURNING id`, usageValues: [
        req.apiUser.userId, localModelId, req.apiUser.keyId, totalTokens,
        result.promptTokens || 0, result.completionTokens || 0,
        result.cachedTokens || 0, weightedTokens,
        provider?.id || null, requestType,
        JSON.stringify(redactMediaForStorage(requestBody?.contents ?? requestBody?.input ?? null)),
        result.content || null, realDeduct,
        latencyMs, clientIp(req), clientMetaFromReq(req).requestSource, clientMetaFromReq(req).userAgent,
        pluginMeta, ...modelIdentityValues(req), ...usageMetricValues(result.metrics)], userId: req.apiUser.userId,
      teamId: req.apiUser.teamId,
      weightedTokens,
      pointsCost: pointsToDeduct, pointsToDeduct: realDeduct });
    if (!usageResult.ok) throw new Error(usageResult.error || '用量记录与扣款失败');
    req._usageRecordId = usageResult.id || null;
    recordQuotaData(req.apiUser.userId, localModelId, totalTokens, weightedTokens, realDeduct);
  } catch (error) {
    Logger.error(`[Bridge/${requestType}] 用量记录错误:`, error);
    if (error.billingFailure) throw error;
  }
}

async function runBridgeModelQueue({
  req, res, sourceDialect, clientDialect, body, stream, clientAlt, clientResponseId,
  requestType, upstreamAction, onSuccess
}) {
  const resolved = resolveModelQueueForRequest(req.apiUser, { ...req, body: body || req.body });
  const modelQueue = resolved.queue;
  if (req.policyDecision?.modelQueueOverride?.length) {
    const policyAllowed = await getAuthorizedModelIds(req.apiUser.userId, modelQueue);
    if (modelQueue.some(id => !policyAllowed.has(id))) {
      sendBridgeError(res, clientDialect, 403, 'One or more policy-selected models are no longer authorized.', { reason: 'PERMISSION_DENIED', code: 'model_access_denied' });
      return null;
    }
  }
  if (resolved.mappingDenied) {
    sendBridgeError(res, clientDialect, 403, `Mapped target for request model '${resolved.requestModelName}' is no longer authorized.`, { reason: 'PERMISSION_DENIED', code: 'model_access_denied' });
    return null;
  }
  if (req.apiUser.modelAuthorization?.deniedModelIds?.length) {
    sendBridgeError(res, clientDialect, 403, 'One or more API Key model bindings are no longer authorized.', {
      reason: 'PERMISSION_DENIED'
    });
    return null;
  }
  if (!modelQueue.length) {
    sendBridgeError(res, clientDialect, 400, 'No model selected. Please select a model from the model library first.', {
      reason: 'INVALID_ARGUMENT'
    });
    return null;
  }
  const estimatedTokens = estimateBridgePromptTokens(body);
  let lastError = null;

  for (let i = 0; i < modelQueue.length; i += 1) {
    req._upstreamAttemptContext.modelIdentity = null;
    const queueModelId = modelQueue[i];
    const hasMore = i < modelQueue.length - 1;
    const modelConfig = await getModelConfig(queueModelId, req.apiUser.userId);
    if (!modelConfig) {
      lastError = { status: 404, message: `Model '${queueModelId}' not found` };
      if (hasMore) continue;
      break;
    }
    const upstreamModel = modelConfig.upstream_model_id || modelConfig.id;
    const rateLimited = checkBridgeRateLimits(req, modelConfig, upstreamModel, estimatedTokens);
    if (rateLimited) {
      sendBridgeError(res, clientDialect, 429, rateLimited, { reason: 'RESOURCE_EXHAUSTED' });
      return null;
    }
    const provider = await getProviderForRequest(modelConfig.provider);
    if (!provider) {
      lastError = { status: 500, message: 'Provider not configured' };
      if (hasMore) continue;
      break;
    }

    req.apiUser._inputPrice = modelConfig.input_price_per_1k_tokens || 0;
    req.apiUser._outputPrice = modelConfig.output_price_per_1k_tokens || 0;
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
        if (hasMore && result.retryable && !res.headersSent) continue;
        if (!res.headersSent) {
          if (clientDialect === 'gemini' || clientDialect === 'interactions') return null;
          return res.status(result.status || 502).json(result.body);
        }
        return null;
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
      if (hasMore && canRetryUpstreamError(error, req._upstreamAttemptContext)) continue;
      break;
    }
  }

  if (lastError && !res.headersSent) {
    const status = lastError.status || 502;
    const message = lastError.message || lastError.body?.error?.message || 'Upstream request failed';
    if (lastError.body && (clientDialect === 'gemini' || clientDialect === 'interactions')) {
      if (clientDialect === 'gemini') {
        return res.status(status).json(lastError.body);
      }
      return res.status(status).json(lastError.body);
    }
    sendBridgeError(res, clientDialect, status, message, { reason: lastError.error?.code });
  }
  return null;
}

module.exports = {
  estimateBridgePromptTokens,
  sendBridgeError,
  checkBridgeRateLimits,
  recordBridgeUsage,
  runBridgeModelQueue,
};
