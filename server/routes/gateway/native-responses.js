'use strict';

async function handleNativeResponses(context) {
  const { req, res, provider, providerWithKey, modelConfig, model, upstreamModel, body, currentProxyInfo, chatBody, respId, input, stream } = context;
  const { endpointCandidatesFor, protocolBridge, makeEndpointProvider, beginEndpointAttempt, cleanBaseUrl, upstreamUrl, buildUpstreamHeaders, getRequestMetrics, fetchWithModelIdentity, UPSTREAM_STREAM_TIMEOUT, canRetryUpstreamError, Logger, isEndpointRetryableStatus, recordModelCall, recordLiveCallTest, captureCallError, forwardUpstreamRetryAfter, sendGenerationFailure, buildUpstreamExceptionError, relaySignatureStream, waitForResponseDrain, forwardUpstreamHeaders, recordQuotaData, calculateCost, adjustBillingCost, calculatePointsToDeduct, buildUsagePluginMeta, redactMediaForStorage, recordUsageAndDeduct, pool, USAGE_METRIC_COLUMNS, usageMetricPlaceholders, clientIp, clientMetaFromReq, modelIdentityValues, usageMetricValues, finalizeJsonSignature, UPSTREAM_TIMEOUT, readUpstreamErrorBody, filterResponsesLiteHeader } = context.services;
  if (!stream || !endpointCandidatesFor(provider, 'responses').some(endpoint => endpoint.format === 'responses')) return false;
  let lastError;

    const upstreamBody = protocolBridge.encodeRequest('responses', protocolBridge.decodeRequest('responses', { ...body, model: upstreamModel }), { quirks: protocolBridge.getDialectCapability('responses').quirks });
    // 未开启透传时去掉 reasoning / reasoning_effort，避免误传给上游
    if (!modelConfig.forward_reasoning_effort) {
      delete upstreamBody.reasoning;
      delete upstreamBody.reasoning_effort;
    }
    // 过滤 undefined 字段
    if (!upstreamBody.input) return res.status(400).json({ error: { message: 'input is required', type: 'invalid_request_error' } });

    {
      // 流式直接透传：先按端点顺序尝试，成功建立上游流后才 flush 客户端 SSE 头
      const liveCallStart = Date.now();
      const responseCandidates = endpointCandidatesFor(provider, 'responses').filter(e => e.format === 'responses');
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
            method: 'POST', headers, body: JSON.stringify(upstreamBody),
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
          Logger.warn(`[EndpointFallback] provider=${provider.id} responses-stream endpoint=${ei + 1}/${responseCandidates.length} status=${upstreamResp.status}，切换下一端点`);          upstreamResp = null;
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
          write: async data => {
            if (!res.write(data)) await waitForResponseDrain(res, req._requestLifecycle?.signal);
          },
          onEvent: event => {
            attempt.markFirstByte();
            if (event.type === 'response.output_text.delta' && event.delta) attempt.markToken('content');
            if (event.type === 'response.function_call_arguments.delta') attempt.markToken('tool');
            if (event.service_tier) attempt.setServiceTier(event.service_tier);
          }
        });
      } catch (error) {
        sendGenerationFailure(res, respId, 502, { error: { message: error.message, code: 'upstream_error' } });
        return;
      }
      const totalContent = relay.content;
      const streamUsage = Object.keys(relay.usage).length ? relay.usage : null;
      const streamCompleted = true;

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
        promptTokens = 0;
        usageEstimated = true;
      }
      const metricsSnapshot = attempt.finish({ promptTokens, completionTokens, completed: streamCompleted });
      const totalTokens = promptTokens + completionTokens;
      recordModelCall(modelConfig.id || model, true);
      recordLiveCallTest(modelConfig.id || model, {
        ok: true,
        latency_ms: Date.now() - liveCallStart,
        promptTokens,
        completionTokens
      });
      if (totalTokens > 0 || totalContent.length > 0) {
        try {
          const calculated = calculateCost(modelConfig, {
            promptTokens,
            completionTokens,
            cachedTokens
          }, req.body);
          const localModelId = modelConfig.id || model;
          const pointsToDeduct = await adjustBillingCost(calculated.weightedTokens, calculated.pointsCost, {
            userId: req.apiUser.userId,
            teamId: req.apiUser.teamId,
            model: modelConfig.id || model,
            provider: provider?.id || null,
            requestType: 'responses',
          });
          // 前置配额决策：usage_records.cost 写实扣值（任一配额有余量 → 0；全部耗尽 → 加权 token 费用）
          const realDeduct = await calculatePointsToDeduct({ userId: req.apiUser.userId, teamId: req.apiUser.teamId, weightedTokens: calculated.weightedTokens, pointsCost: pointsToDeduct });
          const pluginMeta = await buildUsagePluginMeta({
            userId: req.apiUser.userId,
            model: modelConfig.id || model,
            provider: provider?.id || null,
            requestType: 'responses',
            apiKeyId: req.apiUser.keyId,
          }, req.body.messages ?? req.body.input, req.body.system ?? req.body.instructions, req);
          const requestParams = usageEstimated
            ? { estimated: true, estimate_method: 'output_chars/4', prompt_tokens_policy: 'zero_when_unknown' }
            : { estimated: false };
          const usageResult = await recordUsageAndDeduct({ pool, usageQuery: `INSERT INTO usage_records (user_id, model_id, api_key_id, tokens_used, prompt_tokens, completion_tokens,
             cached_tokens, weighted_tokens, provider_id, request_type, messages, response, cost, latency_ms, ip_address, request_params, request_source, user_agent, plugin_meta, requested_model, resolved_model, response_model, ${USAGE_METRIC_COLUMNS})
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, ${usageMetricPlaceholders(23)}) RETURNING id`, usageValues: [req.apiUser.userId, localModelId, req.apiUser.keyId, totalTokens,
             promptTokens, completionTokens, cachedTokens, calculated.weightedTokens,
             provider?.id || null, 'responses',
             typeof input === 'string' ? input : JSON.stringify(redactMediaForStorage(input)), totalContent || null, realDeduct,
             Date.now() - liveCallStart, clientIp(req), JSON.stringify(requestParams),
             clientMetaFromReq(req).requestSource, clientMetaFromReq(req).userAgent,
             pluginMeta, ...modelIdentityValues(req), ...usageMetricValues(metricsSnapshot)], userId: req.apiUser.userId, teamId: req.apiUser.teamId, weightedTokens: calculated.weightedTokens, pointsCost: pointsToDeduct, pointsToDeduct: realDeduct });
        if (!usageResult.ok) throw new Error(usageResult.error || '用量记录与扣款失败');
        req._usageRecordId = usageResult.id || null;
          recordQuotaData(req.apiUser.userId, localModelId, totalTokens, calculated.weightedTokens, realDeduct);
        } catch (err) {
          Logger.warn(`[Responses/Passthru] 计费/用量记录失败: ${err.message}`);
          if (err.billingFailure) {
            if (!res.headersSent) return res.status(500).json({ error: { message: 'Billing failed; request was not charged.', type: 'server_error' } });
            res.destroy(err);
            return;
          }
        }
      }

      await relay.finish();
      if (!res.destroyed && !res.writableEnded) res.end();
      return;
    }

  return true;
}

module.exports = { handleNativeResponses };
