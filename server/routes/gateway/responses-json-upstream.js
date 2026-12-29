'use strict';

const Logger = require('../../logger');
const pluginHooks = require('../../plugins/hooks');
const { finalizeJsonSignature } = require('../../utils/api-signature');
const { scrubResponsesApiResult } = require('../../utils/inject-prompt-scrub');
const { recordLiveCallTest } = require('../../utils/model-test');
const { recordModelCall } = require('../../utils/model-uptime');
const { forwardUpstreamHeaders, getRequestMetrics } = require('../../utils/request-metrics');
const { filterResponsesLiteHeader } = require('../../utils/responses-compat');
const { normalizeUsageTokens } = require('../../utils/token-normalize');
const { prepareUpstreamJsonBody } = require('../../utils/upstream-body-metadata');
const { cleanBaseUrl, upstreamUrl } = require('../../utils/url-validator');
const { applyRouteParameters } = require('./route-parameters');
const { buildUpstreamHeaders } = require('./auth');
const { buildNativeResponsesBody } = require('./formats-responses');
const { captureCallError, fetchWithModelIdentity } = require('./identity');
const { discardEndpointErrorForFallback, endpointBudgetExhausted } = require('./key-fallback');
const { UPSTREAM_TIMEOUT, forwardUpstreamRetryAfter, readUpstreamErrorBody } = require('./upstream');

function createNativeResponsesJsonProxy({ req, res, body, routeParameters, modelId, upstreamModel, forwardReasoning, agent, beforeSuccess }) {
  let upstreamBody;
  let preparedBody;
  return async function proxyNativeResponsesJson(provider, { suppressErrorResponse, hasMoreEndpoints }) {
    upstreamBody ??= applyRouteParameters(buildNativeResponsesBody(body, upstreamModel, forwardReasoning), {}, routeParameters, 'responses', upstreamModel);
    if (!upstreamBody.input) {
      const errorBody = { error: { message: 'input is required', type: 'invalid_request_error' } };
      if (suppressErrorResponse) return { __proxyError: true, status: 400, body: errorBody, retryable: false };
      return res.status(400).json(errorBody);
    }

    const { text, metadata: bodyMetadata } = preparedBody ??= prepareUpstreamJsonBody(upstreamBody);
    const url = upstreamUrl(cleanBaseUrl(provider.base_url), '/responses');
    const headers = buildUpstreamHeaders(provider, req, { 'Content-Type': 'application/json' }, 'responses');
    if (provider.api_key) headers.Authorization = `Bearer ${provider.api_key}`;
    filterResponsesLiteHeader(headers, 'responses', upstreamBody);
    const attempt = getRequestMetrics(req).beginAttempt({
      stream: false, model: upstreamModel, providerId: provider.id, format: 'responses', serviceTier: upstreamBody.service_tier,
    });
    const response = await fetchWithModelIdentity(url, {
      quotaProvider: provider, quotaKey: provider.api_key,
      method: 'POST', headers, body: text,
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT), agent,
      requestContext: req._upstreamAttemptContext,
    }, bodyMetadata);
    if (!response.ok) {
      const { status } = response;
      const fallback = await discardEndpointErrorForFallback(response, req, res, hasMoreEndpoints);
      if (fallback) return fallback;

      const responseData = await readUpstreamErrorBody(response);
      if (!suppressErrorResponse || !hasMoreEndpoints || endpointBudgetExhausted(req)) {
        forwardUpstreamRetryAfter(res, status, response);
      }
      if (suppressErrorResponse) return { __proxyError: true, status, body: responseData, retryable: false };
      recordModelCall(modelId, false);
      recordLiveCallTest(modelId, { ok: false, error: `HTTP ${status}` });
      captureCallError(req, { modelId, providerId: provider.id, requestType: 'responses', status, body: responseData, isFinal: true });
      return res.status(status).json(responseData);
    }

    let responseData = await response.json();
    if (pluginHooks.hasSubscribers('gateway:upstreamResponse')) {
      const rewritten = await pluginHooks.applyUpstreamResponse({ status: response.status, body: responseData }, {
        provider: { id: provider.id, name: provider.name }, model: upstreamModel, requestType: 'responses'
      });
      if (rewritten !== undefined && rewritten !== null) responseData = rewritten;
    }
    if (req.apiUser?.injectPrompt) scrubResponsesApiResult(responseData, req.apiUser.injectPrompt);
    const normalized = normalizeUsageTokens(responseData.usage, 'openai');
    const { promptTokens, completionTokens, cachedTokens } = normalized;
    if (responseData.service_tier) attempt.setServiceTier(responseData.service_tier);
    const metrics = attempt.finish({ promptTokens, completionTokens, cacheCreationTokens: normalized.cacheCreationTokens ?? null, reasoningTokens: normalized.reasoningTokens ?? null, completed: true });
    const result = { promptTokens, completionTokens, cachedTokens, content: responseData.output_text, metrics };
    forwardUpstreamHeaders(res, response.headers);
    try {
      await finalizeJsonSignature(req, res, 'responses', responseData, {
        model: upstreamModel, normalized: { promptTokens, completionTokens, cachedTokens },
        providerName: provider.name, provider,
      });
    } catch (error) {
      Logger.warn(`[Responses/Passthru] 签名生成失败: ${error.message}`);
    }
    if (pluginHooks.hasSubscribers('gateway:finalResponse') && typeof pluginHooks.applyFinalResponseHeaders === 'function') {
      const replaced = await pluginHooks.applyFinalResponseHeaders(res, { provider: { id: provider.id, name: provider.name }, model: upstreamModel, requestType: 'responses' }, responseData);
      if (replaced && typeof replaced === 'object') responseData = replaced;
    }
    await beforeSuccess(provider, result);
    res.json(responseData);
    return result;
  };
}

module.exports = { createNativeResponsesJsonProxy };
