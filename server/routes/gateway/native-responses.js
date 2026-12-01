'use strict';

const { buildNativeResponsesBody } = require('./formats-responses');
const { recordResponsesUsage } = require('./responses-usage');

async function handleNativeResponses(context) {
  const { req, res, provider, providerWithKey, modelConfig, model, upstreamModel, body, currentProxyInfo, respId, input, stream } = context;
  const {
    endpointCandidatesFor, makeEndpointProvider, beginEndpointAttempt, cleanBaseUrl, upstreamUrl,
    buildUpstreamHeaders, getRequestMetrics, fetchWithModelIdentity, UPSTREAM_STREAM_TIMEOUT,
    canRetryUpstreamError, Logger, isEndpointRetryableStatus, recordModelCall, recordLiveCallTest,
    captureCallError, forwardUpstreamRetryAfter, sendGenerationFailure, buildUpstreamExceptionError,
    relaySignatureStream, forwardUpstreamHeaders,
  } = context.services;
  if (!stream) return false;
  const responseCandidates = endpointCandidatesFor(provider, 'responses').filter(endpoint => endpoint.format === 'responses');
  if (!responseCandidates.length) return false;
  let lastError;

    const upstreamBody = buildNativeResponsesBody(body, upstreamModel, modelConfig.forward_reasoning_effort);
    if (!upstreamBody.input) return res.status(400).json({ error: { message: 'input is required', type: 'invalid_request_error' } });
    const upstreamBodyText = JSON.stringify(upstreamBody);

    {
      // 流式直接透传：先按端点顺序尝试，成功建立上游流后才 flush 客户端 SSE 头
      const liveCallStart = Date.now();
      let upstreamResp = null;
      let lastAttemptError = null;
      let attempt = null;
      for (let ei = 0; ei < responseCandidates.length; ei++) {
        const endpoint = responseCandidates[ei];
        const endpointProvider = makeEndpointProvider(provider, endpoint);
        const hasMoreEndpoints = ei < responseCandidates.length - 1;
        beginEndpointAttempt(req, provider, endpoint, ei, responseCandidates.length, 'responses');
        const url = upstreamUrl(cleanBaseUrl(endpoint.url), '/responses');
        const headers = buildUpstreamHeaders(endpointProvider, req, { 'Content-Type': 'application/json' }, 'responses');
        if (endpointProvider.api_key) headers['Authorization'] = `Bearer ${endpointProvider.api_key}`;
        attempt = getRequestMetrics(req).beginAttempt({
          stream: true, model: upstreamModel, providerId: endpointProvider.id, format: 'responses', serviceTier: body.service_tier
        });
        try {
          upstreamResp = await fetchWithModelIdentity(url, {
            quotaProvider: endpointProvider, quotaKey: endpointProvider.api_key,
            method: 'POST', headers, body: upstreamBodyText,
            signal: AbortSignal.timeout(UPSTREAM_STREAM_TIMEOUT),
            agent: currentProxyInfo?.agent,
            requestContext: req._upstreamAttemptContext
          });
        } catch (error) {
          upstreamResp = null;
          lastAttemptError = error;
          if (hasMoreEndpoints && !res.headersSent && canRetryUpstreamError(error, req._upstreamAttemptContext)) {
            Logger.warn(`[EndpointFallback] provider=${provider.id} responses-stream endpoint=${ei + 1}/${responseCandidates.length} 异常，切换下一端点: ${error.message}`);
            continue;
          }
          throw error;
        }
        if (upstreamResp.ok) break;
        const err = await upstreamResp.text();
        if (hasMoreEndpoints && !res.headersSent && isEndpointRetryableStatus(upstreamResp.status)) {
          Logger.warn(`[EndpointFallback] provider=${provider.id} responses-stream endpoint=${ei + 1}/${responseCandidates.length} status=${upstreamResp.status}，切换下一端点`);
          upstreamResp = null;
          continue;
        }
        recordModelCall(modelConfig.id || model, false);
        recordLiveCallTest(modelConfig.id || model, { ok: false, error: `HTTP ${upstreamResp.status}` });
        captureCallError(req, {
          modelId: modelConfig.id || model, providerId: endpointProvider?.id, requestType: 'responses',
          status: upstreamResp.status, body: err, isFinal: true
        });
        forwardUpstreamRetryAfter(res, upstreamResp.status, upstreamResp);
        sendGenerationFailure(res, respId, upstreamResp.status, err);
        return;
      }
      if (!upstreamResp) {
        const error = lastAttemptError || new Error('Upstream request failed: no response');
        lastError = buildUpstreamExceptionError(error, 'openai');
        captureCallError(req, {
          modelId: modelConfig.id || model, providerId: provider?.id, requestType: 'responses',
          status: lastError.status, error, isFinal: true
        });
        return res.status(lastError.status).json(lastError.body);
      }
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-store');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      forwardUpstreamHeaders(res, upstreamResp.headers);
      res.flushHeaders();
      let relay;
      try {
        relay = await relaySignatureStream({
          response: upstreamResp, req, res, format: 'responses', model: upstreamModel,
          provider: providerWithKey,
          onEvent: event => {
            attempt.markFirstByte();
            if (event.type === 'response.output_text.delta' && event.delta) attempt.markToken('content');
            if (event.type === 'response.function_call_arguments.delta') attempt.markToken('tool');
            if (event.service_tier) attempt.setServiceTier(event.service_tier);
          }
        });
      } catch (error) {
        if (!req.aborted && !req._requestLifecycle?.signal.aborted) {
          sendGenerationFailure(res, respId, 502, { error: { message: error.message, code: 'upstream_error' } });
        }
        return;
      }
      try {
        const totalContent = relay.content;
        const streamUsage = Object.keys(relay.usage).length ? relay.usage : null;

        // 计费 + 写入调用记录（此前只扣积分不落库，导致列表/配额不准）
        // 约定：有上游 usage → 精确；无 usage 时 prompt=0、completion≈输出字符/4，并标记 estimated
        let promptTokens = 0;
        let completionTokens = 0;
        let cachedTokens = 0;
        let usageEstimated = false;
        if (streamUsage) {
          promptTokens = streamUsage.input_tokens || streamUsage.prompt_tokens || 0;
          completionTokens = streamUsage.output_tokens || streamUsage.completion_tokens || 0;
          cachedTokens = streamUsage.cached_tokens
            || streamUsage.input_tokens_details?.cached_tokens
            || 0;
        } else if (totalContent.length > 0) {
          // 无 usage 回退：completion-only 粗估（prompt 无法可靠还原，固定 0）
          completionTokens = Math.ceil(totalContent.length / 4);
          usageEstimated = true;
        }
        const metricsSnapshot = attempt.finish({ promptTokens, completionTokens, completed: true });
        recordModelCall(modelConfig.id || model, true);
        recordLiveCallTest(modelConfig.id || model, {
          ok: true,
          latency_ms: Date.now() - liveCallStart,
          promptTokens,
          completionTokens
        });
        const requestParams = usageEstimated
          ? { estimated: true, estimate_method: 'output_chars/4', prompt_tokens_policy: 'zero_when_unknown' }
          : { estimated: false };
        const settled = await recordResponsesUsage(req, res, {
          modelConfig, model, provider, input, liveCallStart, requestParams,
          result: { promptTokens, completionTokens, cachedTokens, content: totalContent, metrics: metricsSnapshot },
        });
        if (!settled) return;

        await relay.finish();
        if (!res.destroyed && !res.writableEnded) res.end();
      } finally {
        relay.release();
      }
      return;
    }

  return true;
}

module.exports = { handleNativeResponses };
