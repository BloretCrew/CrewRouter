'use strict';

// 网关实现：handleResponses

const { filterResponsesLiteHeader, sendResponsesFailure } = require('../../utils/responses-compat');
const { sendGenerationFailure } = require('../../utils/generation-failure');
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
const { buildInjectedPrompt, openaiAppend, anthropicAppend, anthropicMessageAppend, responsesAppend } = require('../../utils/inject-prompt');
const {
  scrubInjectedEcho,
  scrubOpenAiChatCompletion,
  scrubAnthropicResponse,
  scrubResponsesApiResult,
} = require('../../utils/inject-prompt-scrub');
const { canConsumePoints, calculatePointsToDeduct } = require('../../utils/points-deduct');
const { recordUsageAndDeduct } = require('../../utils/balance');
const {
  resolveSignatureConfig,
  preloadSignatureData,
  finalizeJsonSignature,
  finalizeStreamSignature
} = require('../../utils/api-signature');
const proxyPool = require('../../proxy-pool');
const pluginHooks = require('../../plugins/hooks');
const {
  endpointCandidatesFor,
  makeEndpointProvider,
  isEndpointRetryableStatus,
  normalizeProviderEndpoints
} = require('../../utils/provider-endpoints');
const { createRequestLifecycle, combineAbortSignals, waitForResponseDrain } = require('../../utils/request-lifecycle');
const { canRetryUpstreamError } = require('../../utils/upstream-retry-policy');
const protocolBridge = require('../../protocol/bridge');
const wireShapes = require('../../protocol/wire-shapes');
const bridgeProxy = require('../../gateway/bridge-proxy');
const { relaySignatureStream } = require('../../utils/signature-stream-relay');
const {
  USAGE_METRIC_COLUMNS,
  getRequestMetrics,
  markActiveFirstByte,
  markActiveToken,
  usageMetricPlaceholders,
  usageMetricValues,
  forwardUpstreamHeaders,
} = require('../../utils/request-metrics');
const swallowImages = require('../../utils/swallow-images');
const { applySwallowImagesIfEnabled } = swallowImages;
const { redactMediaForStorage } = require('../../utils/media-redact');
const { cleanBaseUrl, upstreamUrl } = require('../../utils/url-validator');

const { buildUpstreamHeaders } = require('./auth');
const { proxyAnthropicForResponses, proxyOpenAIForResponses, streamAnthropicAsResponses, streamOpenAIAsResponses } = require('./bridge-responses');
const { affinityKeyForRequest } = require('./cache-control');
const { convertResponsesInputToMessages, convertTextFormatToResponseFormat, convertToolsToChatCompletions } = require('./formats-responses');
const { handleFusionRequest } = require('./handler-chat');
const { captureCallError, fetchWithModelIdentity, modelIdentityValues } = require('./identity');
const { beginEndpointAttempt, getEffectiveApiKey, runWithEndpointFallback } = require('./key-fallback');
const { adjustBillingCost, checkRateLimit, effectiveRateLimit } = require('./limits');
const { refreshApiUserForRequest, resolveModelQueueForRequest } = require('./model-queue');
const { buildUsagePluginMeta, getModelConfig, getProviderForRequest } = require('./providers');
const { proxyViaBridge, streamBridgeAsClient } = require('./proxy-bridge');
const { UPSTREAM_STREAM_TIMEOUT, UPSTREAM_TIMEOUT, buildUpstreamExceptionError, forwardUpstreamRetryAfter, isProxyErrorResult, readUpstreamErrorBody } = require('./upstream');

async function handleResponses(req, res) {
  if (!await refreshApiUserForRequest(req, res)) return;
  if (!Object.prototype.hasOwnProperty.call(req, '_requestedModel')) req._requestedModel = req.body?.model;
  req._upstreamAttemptContext = { ...req._upstreamAttemptContext, signal: req._requestLifecycle?.signal, requestedModel: req._requestedModel };
  const { tryHandleCrewRouterCommand } = require('../../utils/crewrouter-command');
  if (await tryHandleCrewRouterCommand(req, res)) return;

  // 插件 gateway:requestReceived 钩子：可改写请求体或短路直接响应
  if (pluginHooks.hasSubscribers('gateway:requestReceived')) {
    const out = await pluginHooks.apply('gateway:requestReceived', { body: req.body }, { model: req.body?.model || null, requestType: 'responses' });
    if (out?.shortCircuit) return res.status(out.status || 200).json(out.body ?? {});
    if (out?.body !== undefined) req.body = out.body;
  }
  if (!Object.prototype.hasOwnProperty.call(req, '_requestedModel')) req._requestedModel = req.body?.model;

  // 吞图：剥离 input 中的图片并注入提示（默认禁用）；须在转换/透传前执行
  applySwallowImagesIfEnabled(req);

  const body = req.body;
  let { model, input, stream, temperature, max_output_tokens, top_p, tools, tool_choice, text, reasoning } = body;

  // 注入提示词：放入 Responses input 首条 user 前的 meta user；无配置时请求保持原样
  if (req.apiUser.injectPrompt) {
    body.input = responsesAppend(body.input, req.apiUser.injectPrompt);
  }

  // Fusion 模型检测
  if (model === 'fusion' || model?.startsWith('fusion')) {
    if (!req.apiUser.fusionEnabled) {
      return res.status(403).json({ error: { type: 'fusion_disabled', code: 'fusion_disabled', message: 'Fusion is disabled for this API key.' } });
    }
    // 将 Responses API input 转为 messages 格式供 Fusion 使用
    const messages = convertResponsesInputToMessages(body);
    req.body = { ...req.body, messages, max_tokens: max_output_tokens };
    return await handleFusionRequest(req, res, 'openai');
  }

  // CrewRouter: 使用请求名映射；无匹配时按 Harness 与默认队列回退
  req._requestedModel = req._requestedModel ?? req.body?.model;
  const resolved = resolveModelQueueForRequest(req.apiUser, req);
  const modelQueue = resolved.queue;
  if (resolved.mappingDenied) {
    return res.status(403).json({ error: { message: `Mapped target for request model '${resolved.requestModelName}' is no longer authorized.`, type: 'permission_error', code: 'model_access_denied', model_ids: modelQueue } });
  }
  if (req.apiUser.modelAuthorization?.deniedModelIds?.length) {
    return res.status(403).json({ error: { message: 'One or more API Key model bindings are no longer authorized.', type: 'permission_error', code: 'model_access_denied', model_ids: req.apiUser.modelAuthorization.deniedModelIds } });
  }
  if (!modelQueue.length) {
    return res.status(400).json({ error: { message: 'No model selected. Please select a model from the model library first.', type: 'invalid_request_error' } });
  }

  Logger.info(
    `[Responses] 收到请求: queue=[${modelQueue.join(',')}], stream=${!!stream}` +
    `, input=${typeof input === 'string' ? input.length + 'chars' : Array.isArray(input) ? input.length + 'items' : 'none'}` +
    `, source=${resolved.requestSource}` +
    (resolved.harnessOverride ? ', harness_override=1' : ', harness_override=0')
  );

  // 参数转换（与具体模型无关）
  const messages = convertResponsesInputToMessages(body);
  const chatTools = convertToolsToChatCompletions(wireShapes.collectResponsesTools(body));
  const responseFormat = convertTextFormatToResponseFormat(text);
  const respId = 'resp_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

  let lastError = null;
  let modelConfig = null;
  let upstreamModel = null;
  let provider = null;
  let providerWithKey = null;
  let currentProxyInfo = null;
  let chatBody = null;
  let selectedQueueIndex = -1;

  for (let i = 0; i < modelQueue.length; i++) {
    req._upstreamAttemptContext.modelIdentity = null;
    const queueModelId = modelQueue[i];
    const hasMore = i < modelQueue.length - 1;
    const cfg = await getModelConfig(queueModelId, req.apiUser.userId);
    if (!cfg) {
      Logger.warn(`[Responses] 队列模型未找到 attempt=${i + 1}/${modelQueue.length}: ${queueModelId}`);
      lastError = { status: 404, body: { error: { message: `Model '${queueModelId}' not found`, type: 'not_found_error' } }, retryable: false };
      if (hasMore && lastError.retryable) continue;
      return res.status(404).json(lastError.body);
    }

    const upModel = cfg.upstream_model_id || cfg.id;
    const modelRpm = cfg.rate_limit_rpm || 0;
    const modelTpm = cfg.rate_limit_tpm || 0;
    const policyRateLimits = req.policyRateLimits || {};
    const userRpm = effectiveRateLimit(req.apiUser.userRateLimitRpm, policyRateLimits.rpm);
    const userTpm = effectiveRateLimit(req.apiUser.userRateLimitTpm, policyRateLimits.tpm);
    const effectiveRpm = (modelRpm > 0 && userRpm > 0) ? Math.min(modelRpm, userRpm) : (modelRpm || userRpm);
    const effectiveTpm = (modelTpm > 0 && userTpm > 0) ? Math.min(modelTpm, userTpm) : (modelTpm || userTpm);

    if (effectiveRpm > 0 || effectiveTpm > 0) {
      const estimatedTokens = (typeof input === 'string' ? input.length / 4 : 500);
      const rpmKey = `rpm:${req.apiUser.userId}:${upModel}`;
      const rpmCheck = checkRateLimit(rpmKey, effectiveRpm, 0, 0);
      if (rpmCheck.limited) {
        lastError = { status: 429, body: { error: { message: rpmCheck.reason, type: 'rate_limit_error' } }, retryable: false };
        if (hasMore && lastError.retryable) continue;
        return res.status(429).json(lastError.body);
      }
      const tpmKey = `tpm:${req.apiUser.userId}:${upModel}`;
      const tpmCheck = checkRateLimit(tpmKey, 0, effectiveTpm, Math.ceil(estimatedTokens));
      if (tpmCheck.limited) {
        lastError = { status: 429, body: { error: { message: tpmCheck.reason, type: 'rate_limit_error' } }, retryable: false };
        if (hasMore && lastError.retryable) continue;
        return res.status(429).json(lastError.body);
      }
    }

    const prov = await getProviderForRequest(cfg.provider);
    if (!prov) {
      lastError = { status: 500, body: { error: { message: 'Provider not configured', type: 'server_error' } }, retryable: true };
      if (hasMore && lastError.retryable) continue;
      return res.status(500).json(lastError.body);
    }

    // 流式：Responses 部分路径会先 flush headers，仅对「非流式」做完整顺序回退；
    // 流式仍会跳过不可用模型，选用队列中第一个可用模型。
    modelConfig = cfg;
    upstreamModel = upModel;
    model = queueModelId;
    provider = prov;
    currentProxyInfo = await proxyPool.getProxyAgent(provider, affinityKeyForRequest(req, req.body));
    // 主 Key 预置；非流式/流式实际调用会再走多 Key fallback
    const effectiveApiKey = await getEffectiveApiKey(provider);
    providerWithKey = { ...provider, api_key: effectiveApiKey };
    chatBody = {
      model: upstreamModel, messages, temperature, max_tokens: max_output_tokens, top_p,
      tools: chatTools, tool_choice, response_format: responseFormat, stream: !!stream
    };
    if (body.prompt_cache_key !== undefined) chatBody.prompt_cache_key = body.prompt_cache_key;
    if (body.service_tier !== undefined) chatBody.service_tier = body.service_tier;
    if (body.speed !== undefined) chatBody.speed = body.speed;
    if (stream) chatBody.stream_options = { include_usage: true };
    if (modelConfig.forward_reasoning_effort) {
      if (body.reasoning_effort !== undefined) {
        chatBody.reasoning_effort = body.reasoning_effort;
      } else if (reasoning?.effort !== undefined) {
        chatBody.reasoning_effort = reasoning.effort;
      }
    }
    req.apiUser._inputPrice = modelConfig.input_price_per_1k_tokens || 0;
    req.apiUser._outputPrice = modelConfig.output_price_per_1k_tokens || 0;
    selectedQueueIndex = i;

    // 非流式：在此循环内直接尝试上游并支持回退
    if (!stream) {
      // === 多端点：原生 Responses 透传优先，失败回退到同供应商其他端点（含转换格式）===
      const runNativeResponses = async (pwk, keyOpts) => {
        const url = upstreamUrl(cleanBaseUrl(pwk.base_url), '/responses');
        const headers = buildUpstreamHeaders(pwk, req, { 'Content-Type': 'application/json' }, 'responses');
        if (pwk.api_key) headers['Authorization'] = `Bearer ${pwk.api_key}`;
        // 原样透传客户端请求，仅覆盖 model；不强制注入 max_output_tokens，交由上游/客户端决定。
        const upstreamBody = protocolBridge.encodeRequest('responses', protocolBridge.decodeRequest('responses', { ...body, model: upstreamModel }), { quirks: protocolBridge.getDialectCapability('responses').quirks });
        if (!modelConfig.forward_reasoning_effort) {
          delete upstreamBody.reasoning;
          delete upstreamBody.reasoning_effort;
        }
        filterResponsesLiteHeader(headers, 'responses', upstreamBody);
        if (!upstreamBody.input) {
          if (keyOpts.suppressErrorResponse) {
            return { __proxyError: true, status: 400, body: { error: { message: 'input is required', type: 'invalid_request_error' } }, retryable: false };
          }
          return res.status(400).json({ error: { message: 'input is required', type: 'invalid_request_error' } });
        }
        const passthroughAttempt = getRequestMetrics(req).beginAttempt({
          stream: false, model: upstreamModel, providerId: pwk.id, format: 'responses', serviceTier: body.service_tier
        });
        const upstreamResp = await fetchWithModelIdentity(url, {
          quotaProvider: pwk, quotaKey: pwk.api_key,
          method: 'POST', headers, body: JSON.stringify(upstreamBody),
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT),
          agent: currentProxyInfo?.agent,
          requestContext: req._upstreamAttemptContext
        });
        if (!upstreamResp.ok) {
          const responseData = await readUpstreamErrorBody(upstreamResp);
          if (keyOpts.suppressErrorResponse) {
            // 中间端点：不写响应，交给端点回退决定是否继续。
            // retryable 必须保持 false，模型队列仍沿用"HTTP 错误不换模型"的历史语义。
            // 已是最后一个端点时仍要透出 Retry-After，保持单端点行为不变。
            if (!keyOpts.hasMoreEndpoints) forwardUpstreamRetryAfter(res, upstreamResp.status, upstreamResp);
            return { __proxyError: true, status: upstreamResp.status, body: responseData, retryable: false };
          }
          forwardUpstreamRetryAfter(res, upstreamResp.status, upstreamResp);
          recordModelCall(modelConfig.id || model, false);
          recordLiveCallTest(modelConfig.id || model, { ok: false, error: `HTTP ${upstreamResp.status}` });
          captureCallError(req, {
            modelId: modelConfig.id || model, providerId: pwk?.id, requestType: 'responses',
            status: upstreamResp.status, body: responseData, isFinal: true
          });
          return res.status(upstreamResp.status).json(responseData);
        }
        const responseData = await upstreamResp.json();
        recordModelCall(modelConfig.id || model, true);
        const _pt = responseData.usage?.input_tokens || 0;
        const _ct = responseData.usage?.output_tokens || 0;
        recordLiveCallTest(modelConfig.id || model, { ok: true, promptTokens: _pt, completionTokens: _ct });
        // 注入提示词回显净化：直通响应同样剥离，且先于用量入库保证记录一致（仅启用注入的请求）
        if (req.apiUser?.injectPrompt) {
          scrubResponsesApiResult(responseData, req.apiUser.injectPrompt);
        }
        const usage = responseData.usage || {};
        const promptTokens = usage.input_tokens || 0;
        const completionTokens = usage.output_tokens || 0;
        if (responseData.service_tier) passthroughAttempt.setServiceTier(responseData.service_tier);
        const passthroughMetrics = passthroughAttempt.finish({ promptTokens, completionTokens, completed: true });
        const totalTokens = promptTokens + completionTokens;
        const cachedTokens = usage.cached_tokens || 0;
        const calculated = calculateCost(modelConfig, { promptTokens, completionTokens, cachedTokens }, req.body);
        if (totalTokens > 0) {
          try {
            const pointsToDeduct = await adjustBillingCost(calculated.weightedTokens, calculated.pointsCost, {
              userId: req.apiUser.userId,
              teamId: req.apiUser.teamId,
              model: modelConfig.id || model,
              provider: pwk?.id || null,
              requestType: 'responses',
            });
            // 前置配额决策：usage_records.cost 写实扣值（任一配额有余量 → 0；全部耗尽 → 加权 token 费用）
            const realDeduct = await calculatePointsToDeduct({ userId: req.apiUser.userId, teamId: req.apiUser.teamId, weightedTokens: calculated.weightedTokens, pointsCost: pointsToDeduct });
            const pluginMeta = await buildUsagePluginMeta({
              userId: req.apiUser.userId,
              model: modelConfig.id || model,
              provider: pwk?.id || null,
              requestType: 'responses',
              apiKeyId: req.apiUser.keyId,
            }, req.body.messages ?? req.body.input, req.body.system ?? req.body.instructions, req);
            const localModelId = modelConfig.id || model;
            const usageResult = await recordUsageAndDeduct({ pool, usageQuery: `INSERT INTO usage_records (user_id, model_id, api_key_id, tokens_used, prompt_tokens, completion_tokens,
               cached_tokens, weighted_tokens, provider_id, request_type, messages, response, cost, latency_ms, ip_address, request_source, user_agent, plugin_meta, requested_model, resolved_model, response_model, ${USAGE_METRIC_COLUMNS})
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, ${usageMetricPlaceholders(22)}) RETURNING id`, usageValues: [req.apiUser.userId, localModelId, req.apiUser.keyId, totalTokens,
               promptTokens, completionTokens, cachedTokens, calculated.weightedTokens,
               pwk?.id || null, 'responses',
               typeof input === 'string' ? input : JSON.stringify(redactMediaForStorage(input)), responseData.output_text || null, realDeduct,
               null, clientIp(req), clientMetaFromReq(req).requestSource, clientMetaFromReq(req).userAgent,
               pluginMeta, ...modelIdentityValues(req), ...usageMetricValues(passthroughMetrics)], userId: req.apiUser.userId, teamId: req.apiUser.teamId, weightedTokens: calculated.weightedTokens, pointsCost: pointsToDeduct, pointsToDeduct: realDeduct });
            if (!usageResult.ok) throw new Error(usageResult.error || '用量记录与扣款失败');
            req._usageRecordId = usageResult.id || null;
            recordQuotaData(req.apiUser.userId, localModelId, totalTokens, calculated.weightedTokens, realDeduct);
          } catch (err) {
            Logger.error('[Responses/Passthru] 用量记录错误:', err);
            if (err.billingFailure) {
              if (!res.headersSent) return res.status(500).json({ error: { message: 'Billing failed; request was not charged.', type: 'server_error' } });
              res.destroy(err);
              return;
            }
          }
        }
        forwardUpstreamHeaders(res, upstreamResp.headers);
        try {
          await finalizeJsonSignature(req, res, 'responses', responseData, {
            model: upstreamModel, normalized: { promptTokens, completionTokens, cachedTokens },
            providerName: pwk.name, provider: pwk
          });
        } catch (error) {
          Logger.warn(`[Responses/Passthru] 签名生成失败: ${error.message}`);
        }
        return res.json(responseData);
      };

      const liveCallStart = Date.now();
      try {
        let result;
        result = await runWithEndpointFallback(provider, req, res, hasMore, 'responses', async (pwk, keyOpts) => {
          providerWithKey = pwk;
          const proxyOpts = { suppressErrorResponse: keyOpts.suppressErrorResponse };
          if (pwk.format === 'responses') return runNativeResponses(pwk, keyOpts);
          if (pwk.format === 'gemini') {
            return proxyViaBridge({
              provider: pwk,
              model: upstreamModel,
              body: chatBody,
              sourceDialect: 'openai',
              clientDialect: 'responses',
              stream: false,
              res,
              req,
              options: {
                suppressErrorResponse: keyOpts.suppressErrorResponse,
                requestType: 'responses',
                clientResponseId: respId,
                scrubPrompt: req.apiUser?.injectPrompt || ''
              }
            });
          }
          if (pwk.format === 'anthropic') {
            return proxyAnthropicForResponses(pwk, upstreamModel, chatBody, res, req, respId, body, proxyOpts);
          }
          return proxyOpenAIForResponses(pwk, upstreamModel, chatBody, res, req, respId, body, proxyOpts);
        });

        if (isProxyErrorResult(result)) {
          recordModelCall(modelConfig.id || model, false);
          recordLiveCallTest(modelConfig.id || model, { ok: false, latency_ms: Date.now() - liveCallStart, error: `HTTP ${result.status}` });
          lastError = { status: result.status, body: result.body, retryable: result.retryable };
          const willRetry = hasMore && result.retryable;
          captureCallError(req, {
            modelId: modelConfig.id || model, providerId: provider?.id, requestType: 'responses',
            status: result.status, body: result.body, latencyMs: Date.now() - liveCallStart, isFinal: !willRetry
          });
          if (willRetry) {
            Logger.warn(`[Responses] 队列回退 attempt=${i + 1}/${modelQueue.length} model=${queueModelId} status=${result.status}`);
            continue;
          }
          return res.status(result.status || 502).json(result.body);
        }

        if (!result) {
          recordModelCall(modelConfig.id || model, false);
          recordLiveCallTest(modelConfig.id || model, { ok: false, latency_ms: Date.now() - liveCallStart, error: 'upstream_error' });
          captureCallError(req, {
            modelId: modelConfig.id || model, providerId: provider?.id, requestType: 'responses',
            status: 502, body: { error: { message: 'upstream_error', type: 'server_error' } },
            latencyMs: Date.now() - liveCallStart, isFinal: true
          });
          return;
        }

        recordModelCall(modelConfig.id || model, true);
        recordLiveCallTest(modelConfig.id || model, {
          ok: true,
          latency_ms: Date.now() - liveCallStart,
          promptTokens: result.promptTokens,
          completionTokens: result.completionTokens
        });

        const totalTokens = (result.promptTokens || 0) + (result.completionTokens || 0);
        let weightedTokens = 0;
        let pointsCost = 0;
        if (totalTokens > 0) {
          const calculated = calculateCost(modelConfig, result, req.body);
          weightedTokens = calculated.weightedTokens;
          pointsCost = calculated.pointsCost;
        }

        if (pointsCost > 0 || totalTokens > 0) {
          try {
            const pointsToDeduct = await adjustBillingCost(weightedTokens, pointsCost, {
              userId: req.apiUser.userId,
              teamId: req.apiUser.teamId,
              model: modelConfig.id || model,
              provider: provider?.id || null,
              requestType: 'responses',
            });
            // 前置配额决策：usage_records.cost 写实扣值（任一配额有余量 → 0；全部耗尽 → 加权 token 费用）
            const realDeduct = await calculatePointsToDeduct({ userId: req.apiUser.userId, teamId: req.apiUser.teamId, weightedTokens, pointsCost: pointsToDeduct });
            const pluginMeta = await buildUsagePluginMeta({
              userId: req.apiUser.userId,
              model: modelConfig.id || model,
              provider: provider?.id || null,
              requestType: 'responses',
              apiKeyId: req.apiUser.keyId,
            }, req.body.messages ?? req.body.input, req.body.system ?? req.body.instructions, req);
            const localModelId = modelConfig.id || model;
            const latencyMs = Date.now() - liveCallStart;
            const usageResult = await recordUsageAndDeduct({ pool, usageQuery: `INSERT INTO usage_records (user_id, model_id, api_key_id, tokens_used, prompt_tokens, completion_tokens,
               cached_tokens, weighted_tokens, provider_id, request_type, messages, response, cost, latency_ms, ip_address, request_source, user_agent, plugin_meta, requested_model, resolved_model, response_model, ${USAGE_METRIC_COLUMNS})
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, ${usageMetricPlaceholders(22)}) RETURNING id`, usageValues: [req.apiUser.userId, localModelId, req.apiUser.keyId, totalTokens,
               result.promptTokens || 0, result.completionTokens || 0,
               result.cachedTokens || 0, weightedTokens,
               provider?.id || null, 'responses',
               typeof input === 'string' ? input : JSON.stringify(redactMediaForStorage(input)), result.content || null, realDeduct,
               latencyMs, clientIp(req), clientMetaFromReq(req).requestSource, clientMetaFromReq(req).userAgent,
               pluginMeta, ...modelIdentityValues(req), ...usageMetricValues(result.metrics)], userId: req.apiUser.userId, teamId: req.apiUser.teamId, weightedTokens, pointsCost: pointsToDeduct, pointsToDeduct: realDeduct });
        if (!usageResult.ok) throw new Error(usageResult.error || '用量记录与扣款失败');
        req._usageRecordId = usageResult.id || null;
            recordQuotaData(req.apiUser.userId, localModelId, totalTokens, weightedTokens, realDeduct);
          } catch (err) {
            Logger.error('[Responses] 用量记录错误:', err);
            if (err.billingFailure) {
              if (!res.headersSent) return res.status(500).json({ error: { message: 'Billing failed; request was not charged.', type: 'server_error' } });
              res.destroy(err);
              return;
            }
          }
        }
        return;
      } catch (error) {
        Logger.error(`[Responses] 代理错误 attempt=${i + 1}/${modelQueue.length}: model=${model}, error=${error.message}`);
        recordModelCall(modelConfig.id || model, false);
        recordLiveCallTest(modelConfig.id || model, { ok: false, latency_ms: Date.now() - liveCallStart, error: error.message });
        lastError = buildUpstreamExceptionError(error, 'openai');
        const willRetry = hasMore && !res.headersSent && canRetryUpstreamError(error, req._upstreamAttemptContext);
        captureCallError(req, {
          modelId: modelConfig.id || model, providerId: provider?.id, requestType: 'responses',
          status: lastError.status, error, latencyMs: Date.now() - liveCallStart, isFinal: !willRetry
        });
        if (res.headersSent) return;
        if (willRetry) continue;
        return res.status(lastError.status).json(lastError.body);
      }
    }

    // 流式：选中第一个可用模型后跳出，走下方原有流式逻辑
    break;
  }

  if (!modelConfig || !provider) {
    if (lastError && !res.headersSent) {
      return res.status(lastError.status || 502).json(lastError.body);
    }
    return res.status(400).json({ error: { message: 'No model selected. Please select a model from the model library first.', type: 'invalid_request_error' } });
  }

  if (!stream) {
    // 非流式已在循环内处理完毕
    if (lastError && !res.headersSent) {
      return res.status(lastError.status || 502).json(lastError.body);
    }
    return;
  }

  Logger.info(`[Responses] 流式使用队列模型 attempt=${selectedQueueIndex + 1}/${modelQueue.length}: ${model} -> ${upstreamModel}`);

  // === Responses 格式供应商直接透传 ===
  // 当上游原生支持 Responses API，直接透传请求体到 /v1/responses
  if (endpointCandidatesFor(provider, 'responses').some(e => e.format === 'responses')) {
    const upstreamBody = protocolBridge.encodeRequest('responses', protocolBridge.decodeRequest('responses', { ...body, model: upstreamModel }), { quirks: protocolBridge.getDialectCapability('responses').quirks });
    // 未开启透传时去掉 reasoning / reasoning_effort，避免误传给上游
    if (!modelConfig.forward_reasoning_effort) {
      delete upstreamBody.reasoning;
      delete upstreamBody.reasoning_effort;
    }
    // 过滤 undefined 字段
    if (!upstreamBody.input) return res.status(400).json({ error: { message: 'input is required', type: 'invalid_request_error' } });

    if (stream) {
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

    // 非流式直接透传
    const attempt = getRequestMetrics(req).beginAttempt({
      stream: false, model: upstreamModel, providerId: provider.id, format: 'responses', serviceTier: body.service_tier
    });
    const upstreamResp = await fetchWithModelIdentity(url, {
      quotaProvider: providerWithKey, quotaKey: providerWithKey.api_key,
      method: 'POST', headers, body: JSON.stringify(upstreamBody),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT),
      agent: currentProxyInfo?.agent,
      requestContext: req._upstreamAttemptContext
    });
    if (!upstreamResp.ok) {
      forwardUpstreamRetryAfter(res, upstreamResp.status, upstreamResp);
      const responseData = await readUpstreamErrorBody(upstreamResp);
      recordModelCall(modelConfig.id || model, false);
      recordLiveCallTest(modelConfig.id || model, { ok: false, error: `HTTP ${upstreamResp.status}` });
      captureCallError(req, {
        modelId: modelConfig.id || model, providerId: provider?.id, requestType: 'responses',
        status: upstreamResp.status, body: responseData, isFinal: true
      });
      return res.status(upstreamResp.status).json(responseData);
    }
    const responseData = await upstreamResp.json();
    recordModelCall(modelConfig.id || model, true);
    const _pt = responseData.usage?.input_tokens || 0;
    const _ct = responseData.usage?.output_tokens || 0;
    recordLiveCallTest(modelConfig.id || model, { ok: true, promptTokens: _pt, completionTokens: _ct });
    if (responseData.service_tier) attempt.setServiceTier(responseData.service_tier);

    // 计费
    const usage = responseData.usage || {};
    const promptTokens = usage.input_tokens || 0;
    const completionTokens = usage.output_tokens || 0;
    const metricsSnapshot = attempt.finish({ promptTokens, completionTokens, completed: true });
    const totalTokens = promptTokens + completionTokens;
    const cachedTokens = usage.cached_tokens || 0;
    const calculated = calculateCost(modelConfig, { promptTokens, completionTokens, cachedTokens }, req.body);
    const weightedTokens = calculated.weightedTokens;
    const pointsCost = calculated.pointsCost;

    if (totalTokens > 0) {
      try {
        const pointsToDeduct = await adjustBillingCost(weightedTokens, pointsCost, {
          userId: req.apiUser.userId,
          teamId: req.apiUser.teamId,
          model: modelConfig.id || model,
          provider: provider?.id || null,
          requestType: 'responses',
        });
        // 前置配额决策：usage_records.cost 写实扣值（任一配额有余量 → 0；全部耗尽 → 加权 token 费用）
        const realDeduct = await calculatePointsToDeduct({ userId: req.apiUser.userId, teamId: req.apiUser.teamId, weightedTokens, pointsCost: pointsToDeduct });
        const pluginMeta = await buildUsagePluginMeta({
          userId: req.apiUser.userId,
          model: modelConfig.id || model,
          provider: provider?.id || null,
          requestType: 'responses',
          apiKeyId: req.apiUser.keyId,
        }, req.body.messages ?? req.body.input, req.body.system ?? req.body.instructions, req);

        const localModelId = modelConfig.id || model;
        const usageResult = await recordUsageAndDeduct({ pool, usageQuery: `INSERT INTO usage_records (user_id, model_id, api_key_id, tokens_used, prompt_tokens, completion_tokens,
           cached_tokens, weighted_tokens, provider_id, request_type, messages, response, cost, latency_ms, ip_address, request_source, user_agent, plugin_meta, requested_model, resolved_model, response_model, ${USAGE_METRIC_COLUMNS})
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, ${usageMetricPlaceholders(22)}) RETURNING id`, usageValues: [req.apiUser.userId, localModelId, req.apiUser.keyId, totalTokens,
           promptTokens, completionTokens, cachedTokens, weightedTokens,
           provider?.id || null, 'responses',
           typeof input === 'string' ? input : JSON.stringify(redactMediaForStorage(input)), responseData.output_text || null, realDeduct,
           null, clientIp(req), clientMetaFromReq(req).requestSource, clientMetaFromReq(req).userAgent,
           pluginMeta, ...modelIdentityValues(req), ...usageMetricValues(metricsSnapshot)], userId: req.apiUser.userId, teamId: req.apiUser.teamId, weightedTokens, pointsCost: pointsToDeduct, pointsToDeduct: realDeduct });
        if (!usageResult.ok) throw new Error(usageResult.error || '用量记录与扣款失败');
        req._usageRecordId = usageResult.id || null;
        recordQuotaData(req.apiUser.userId, localModelId, totalTokens, weightedTokens, realDeduct);
      } catch (err) {
        Logger.error('[Responses/Passthru] 用量记录错误:', err);
        if (err.billingFailure) {
          if (!res.headersSent) return res.status(500).json({ error: { message: 'Billing failed; request was not charged.', type: 'server_error' } });
          res.destroy(err);
          return;
        }
      }
    }

    forwardUpstreamHeaders(res, upstreamResp.headers);
    try {
      await finalizeJsonSignature(req, res, 'responses', responseData, {
        model,
        normalized: { promptTokens, completionTokens, cachedTokens },
        providerName: provider?.name,
        provider
      });
    } catch (e) {
      Logger.warn(`[Responses/Passthru] 签名生成失败: ${e.message}`);
    }
    res.json(responseData);
    return;
  }

  const liveCallStart = Date.now();
  try {
    let result;
    if (stream) {
      // 流式模式：按端点顺序尝试，成功建立上游流后才 flush 客户端 SSE 头
      const writeWithDrain = (data) => {
        if (res.writableEnded) return false;
        const ok = res.write(data);
        return ok;
      };
      const waitForDrain = () => waitForResponseDrain(res, req._requestLifecycle?.signal);

      const streamCandidates = endpointCandidatesFor(provider, 'responses');
      let streamAttempt = null;
      let response = null;
      let streamEndpoint = null;
      let lastStreamError = null;
      let streamErrText = null;
      for (let ei = 0; ei < streamCandidates.length; ei++) {
        const endpoint = streamCandidates[ei];
        const endpointProvider = makeEndpointProvider(provider, endpoint);
        const hasMoreEndpoints = ei < streamCandidates.length - 1;
        beginEndpointAttempt(req, provider, endpoint, ei, streamCandidates.length, 'responses');
        const isAnthropic = endpoint.format === 'anthropic';
        const isGemini = endpoint.format === 'gemini';
        const url = isGemini
          ? bridgeProxy.buildUpstreamEndpoint(endpointProvider, upstreamModel, { stream: true }).url
          : upstreamUrl(cleanBaseUrl(endpoint.url), isAnthropic ? '/messages' : '/chat/completions');
        const headers = isAnthropic
          ? buildUpstreamHeaders(endpointProvider, req, { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' })
          : buildUpstreamHeaders(endpointProvider, req, { 'Content-Type': 'application/json' }, isGemini ? 'gemini' : undefined);
        if (endpointProvider.api_key) {
          if (isAnthropic) headers['x-api-key'] = endpointProvider.api_key;
          else if (isGemini) headers['x-goog-api-key'] = endpointProvider.api_key;
          else headers['Authorization'] = `Bearer ${endpointProvider.api_key}`;
        }
        const upstreamPayload = isGemini
          ? bridgeProxy.buildUpstreamPayload(endpointProvider, protocolBridge.decodeRequest('openai', chatBody), { stream: true })
          : (isAnthropic
            ? protocolBridge.encodeRequest('anthropic', protocolBridge.decodeRequest('openai', chatBody), { quirks: protocolBridge.getDialectCapability('anthropic').quirks })
            : chatBody);
        streamAttempt = getRequestMetrics(req).beginAttempt({
          stream: true, model: upstreamModel, providerId: endpointProvider.id, format: endpoint.format
        });
        try {
          response = await fetchWithModelIdentity(url, {
            quotaProvider: endpointProvider, quotaKey: endpointProvider.api_key,
            method: 'POST', headers, body: JSON.stringify(upstreamPayload),
            signal: AbortSignal.timeout(UPSTREAM_STREAM_TIMEOUT),
            agent: currentProxyInfo?.agent,
            requestContext: req._upstreamAttemptContext
          });
        } catch (error) {
          response = null;
          lastStreamError = error;
          if (hasMoreEndpoints && !res.headersSent && canRetryUpstreamError(error, req._upstreamAttemptContext)) {
            Logger.warn(`[EndpointFallback] provider=${provider.id} responses-stream endpoint=${ei + 1}/${streamCandidates.length} 异常，切换下一端点: ${error.message}`);
            continue;
          }
          throw error;
        }
        if (response.ok) { streamEndpoint = endpoint; break; }
        streamErrText = await response.text();
        if (hasMoreEndpoints && !res.headersSent && isEndpointRetryableStatus(response.status)) {
          Logger.warn(`[EndpointFallback] provider=${provider.id} responses-stream endpoint=${ei + 1}/${streamCandidates.length} status=${response.status}，切换下一端点`);
          response = null;
          continue;
        }
        break;
      }
      if (!response) {
        const error = lastStreamError || new Error('Upstream request failed: no response');
        lastError = buildUpstreamExceptionError(error, 'openai');
        captureCallError(req, {
          modelId: modelConfig.id || model, providerId: provider?.id, requestType: 'responses',
          status: lastError.status, error, isFinal: true
        });
        return res.status(lastError.status).json(lastError.body);
      }
      if (!response.ok) {
        forwardUpstreamRetryAfter(res, response.status, response);
        Logger.error(`[Responses/${streamEndpoint?.format === 'anthropic' ? 'Anthropic' : 'OpenAI'}] 上游错误: status=${response.status}`);
        captureCallError(req, {
          modelId: modelConfig.id || model, providerId: provider?.id, requestType: 'responses',
          status: response.status, body: streamErrText, isFinal: true
        });
        sendGenerationFailure(res, respId, response.status, streamErrText);
        return;
      }

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-store');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      forwardUpstreamHeaders(res, response.headers);
      res.flushHeaders();
      const reader = streamEndpoint?.format === 'gemini' ? null : response.body.getReader();
      const decoder = streamEndpoint?.format === 'gemini' ? null : new TextDecoder();
      result = streamEndpoint?.format === 'gemini'
        ? await streamBridgeAsClient({
          response,
          upstreamFormat: 'gemini',
          clientDialect: 'responses',
          req,
          res,
          id: respId,
          model: upstreamModel,
          provider: providerWithKey,
          write: writeWithDrain
        })
        : (streamEndpoint?.format === 'anthropic'
          ? await streamAnthropicAsResponses(reader, decoder, res, req, respId, upstreamModel, body, writeWithDrain, waitForDrain, { provider: providerWithKey, providerName: providerWithKey.name })
          : await streamOpenAIAsResponses(reader, decoder, res, req, respId, upstreamModel, body, writeWithDrain, waitForDrain, { provider: providerWithKey, providerName: providerWithKey.name }));

      const streamMetrics = streamAttempt.finish({
        promptTokens: result?.promptTokens,
        completionTokens: result?.completionTokens,
        completed: true
      });
      if (result) result.metrics = streamMetrics;
      res.end();
    } else {
      // 非流式在循环内已处理并 return，这里只在极端情况下兜底。
      // 兜底也走端点回退，确保多端点供应商不会退回只读主端点的旧路径。
      const fallbackEndpoint = endpointCandidatesFor(provider, 'responses')[0];
      const fallbackProvider = fallbackEndpoint ? makeEndpointProvider(provider, fallbackEndpoint) : provider;
      if (fallbackProvider.format === 'gemini') {
        result = await proxyViaBridge({
          provider: fallbackProvider,
          model: upstreamModel,
          body: chatBody,
          sourceDialect: 'openai',
          clientDialect: 'responses',
          stream: false,
          res,
          req,
          options: { requestType: 'responses', clientResponseId: respId, scrubPrompt: req.apiUser?.injectPrompt || '' }
        });
      } else if (fallbackProvider.format === 'anthropic') {
        result = await proxyAnthropicForResponses(fallbackProvider, upstreamModel, chatBody, res, req, respId, body);
      } else {
        result = await proxyOpenAIForResponses(fallbackProvider, upstreamModel, chatBody, res, req, respId, body);
      }
    }

    if (!result) {
      recordModelCall(modelConfig.id || model, false);
      recordLiveCallTest(modelConfig.id || model, { ok: false, latency_ms: Date.now() - liveCallStart, error: 'upstream_error' });
      captureCallError(req, {
        modelId: modelConfig.id || model, providerId: provider?.id, requestType: 'responses',
        status: 502, body: { error: { message: 'upstream_error', type: 'server_error' } },
        latencyMs: Date.now() - liveCallStart, isFinal: true
      });
      return;
    }
    recordModelCall(modelConfig.id || model, true);
    recordLiveCallTest(modelConfig.id || model, {
      ok: true,
      latency_ms: Date.now() - liveCallStart,
      promptTokens: result.promptTokens,
      completionTokens: result.completionTokens
    });

    // 记录使用量
    const totalTokens = (result.promptTokens || 0) + (result.completionTokens || 0);
    let weightedTokens = 0;
    let pointsCost = 0;
    if (totalTokens > 0) {
      const calculated = calculateCost(modelConfig, result, req.body);
      weightedTokens = calculated.weightedTokens || 0;
      pointsCost = calculated.pointsCost || 0;
    }

    if (pointsCost > 0 || totalTokens > 0) {
      try {
        const pointsToDeduct = await adjustBillingCost(weightedTokens, pointsCost, {
          userId: req.apiUser.userId,
          teamId: req.apiUser.teamId,
          model: modelConfig.id || model,
          provider: provider?.id || null,
          requestType: 'responses',
        });
        // 前置配额决策：usage_records.cost 写实扣值（任一配额有余量 → 0；全部耗尽 → 加权 token 费用）
        const realDeduct = await calculatePointsToDeduct({ userId: req.apiUser.userId, teamId: req.apiUser.teamId, weightedTokens, pointsCost: pointsToDeduct });
        const pluginMeta = await buildUsagePluginMeta({
          userId: req.apiUser.userId,
          model: modelConfig.id || model,
          provider: provider?.id || null,
          requestType: 'responses',
          apiKeyId: req.apiUser.keyId,
        }, req.body.messages ?? req.body.input, req.body.system ?? req.body.instructions, req);

        const localModelId = modelConfig.id || model;
        const latencyMs = typeof liveCallStart === 'number' ? Date.now() - liveCallStart : null;
        const usageResult = await recordUsageAndDeduct({ pool, usageQuery: `INSERT INTO usage_records (user_id, model_id, api_key_id, tokens_used, prompt_tokens, completion_tokens,
           cached_tokens, weighted_tokens, provider_id, request_type, messages, response, cost, latency_ms, ip_address, request_source, user_agent, plugin_meta, requested_model, resolved_model, response_model, ${USAGE_METRIC_COLUMNS})
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, ${usageMetricPlaceholders(22)}) RETURNING id`, usageValues: [req.apiUser.userId, localModelId, req.apiUser.keyId, totalTokens,
           result.promptTokens || 0, result.completionTokens || 0,
           result.cachedTokens || 0, weightedTokens,
           provider?.id || null, 'responses',
           typeof input === 'string' ? input : JSON.stringify(redactMediaForStorage(input)), result.content || null, realDeduct,
           latencyMs, clientIp(req), clientMetaFromReq(req).requestSource, clientMetaFromReq(req).userAgent,
           pluginMeta, ...modelIdentityValues(req), ...usageMetricValues(result.metrics)], userId: req.apiUser.userId, teamId: req.apiUser.teamId, weightedTokens, pointsCost: pointsToDeduct, pointsToDeduct: realDeduct });
        if (!usageResult.ok) throw new Error(usageResult.error || '用量记录与扣款失败');
        req._usageRecordId = usageResult.id || null;
        recordQuotaData(req.apiUser.userId, localModelId, totalTokens, weightedTokens, realDeduct);
      } catch (err) {
        Logger.error('[Responses] 用量记录错误:', err);
        if (err.billingFailure) {
          if (!res.headersSent) return res.status(500).json({ error: { message: 'Billing failed; request was not charged.', type: 'server_error' } });
          res.destroy(err);
          return;
        }
      }
    }
  } catch (error) {
    Logger.error(`[Responses] 代理错误: provider=${provider.id}, model=${model}, error=${error.message}`);
    recordModelCall(modelConfig.id || model, false);
    recordLiveCallTest(modelConfig.id || model, {
      ok: false,
      latency_ms: typeof liveCallStart === 'number' ? Date.now() - liveCallStart : undefined,
      error: error.message
    });
    const mapped = buildUpstreamExceptionError(error, 'openai');
    captureCallError(req, {
      modelId: modelConfig?.id || model, providerId: provider?.id, requestType: 'responses',
      status: mapped.status, error,
      latencyMs: typeof liveCallStart === 'number' ? Date.now() - liveCallStart : undefined,
      isFinal: true
    });
    sendGenerationFailure(res, respId, mapped.status, mapped.body);
  }
}

module.exports = {
  handleResponses,
};
