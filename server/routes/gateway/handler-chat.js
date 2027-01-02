'use strict';
const routeTrace = require('../../utils/gateway-route-trace');

// 网关实现：handleChatCompletion, collectDiscoverableKeyModels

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
const { buildInjectedPrompt, openaiAppend, anthropicAppend, anthropicMessageAppend, responsesAppend } = require('../../utils/inject-prompt');
const {
  scrubOpenAiChatCompletion,
  scrubAnthropicResponse,
  scrubResponsesApiResult,
} = require('../../utils/inject-prompt-scrub');
const { canConsumePoints } = require('../../utils/points-deduct');
const { recordUsageAndDeduct } = require('../../utils/balance');
const pluginHooks = require('../../plugins/hooks');
const {
  getPrimaryApiKey,
  buildKeyAttemptOrder,
  normalizeProviderKeyEntries
} = require('../../utils/provider-keys');
const {
  endpointCandidatesFor,
  makeEndpointProvider,
  isEndpointRetryableStatus,
  normalizeProviderEndpoints
} = require('../../utils/provider-endpoints');
const { canRetryUpstreamError } = require('../../utils/upstream-retry-policy');
const protocolBridge = require('../../protocol/bridge');
const providerExtensionRegistry = require('../../utils/provider-extension-registry');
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

const { adjustBillingCost, settleBillingBudget } = require('./billing-hook');
const { handleFusionRequest } = require('./handler-fusion');
const { bridgeRequest, captureCallError, modelIdentityValues } = require('./identity');
const { runWithEndpointFallback } = require('./key-fallback');
const { TEST_MODEL_TEXT, TEST_MODEL_THINKING, refreshApiUserForRequest, resolveModelQueueForRequest, recordRequestModelBindingUse, markSessionFailureForQueue } = require('./model-queue');
const { resolveRequestModelQueue } = require('./model-resolution');
const { modelRouteParameters } = require('./route-parameters');
const { buildUsagePluginMeta, getModelConfig, getProviderForRequest } = require('./providers');
const { proxyAnthropic } = require('./proxy-anthropic');
const { proxyViaBridge } = require('./proxy-bridge');
const { proxyChatToResponses, proxyOpenAI } = require('./proxy-openai');
const { createModelRateLimitCheck, checkPluginRateLimit } = require('./rate-limit');
const { buildUpstreamExceptionError, isProxyErrorResult } = require('./upstream');

async function handleChatCompletion(req, res) {
  if (!await refreshApiUserForRequest(req, res)) return;
  if (!Object.prototype.hasOwnProperty.call(req, '_requestedModel')) req._requestedModel = req.body?.model;
  req._upstreamAttemptContext = { ...req._upstreamAttemptContext, signal: req._requestLifecycle?.signal, requestedModel: req._requestedModel };
  const { tryHandleCrewRouterCommand } = require('../../utils/crewrouter-command');
  if (await tryHandleCrewRouterCommand(req, res)) return;

  // 插件 gateway:requestReceived 钩子：可改写请求体或短路直接响应
  if (pluginHooks.hasSubscribers('gateway:requestReceived')) {
    const out = await pluginHooks.apply('gateway:requestReceived', { body: req.body }, { model: req.body?.model || null, requestType: 'openai' });
    if (out?.shortCircuit) return res.status(out.status || 200).json(out.body ?? {});
    if (out?.body !== undefined) req.body = out.body;
  }
  const requestExtensions = await require('./plugin-pipeline').applyGatewayRequestExtensions(req, { model: req.body?.model || null, requestType: 'openai' });
  if (requestExtensions?.blocked) {
    for (const [header, value] of Object.entries(requestExtensions.headers || {})) { try { res.setHeader(header, value); } catch {} }
    return res.status(requestExtensions.status || 400).json(requestExtensions.body ?? {});
  }
  if (!Object.prototype.hasOwnProperty.call(req, '_requestedModel')) req._requestedModel = req.body?.model;
  const shortcutEntry = await require('./shortcut-entry').applyShortcutEntry(req, res, { protocol: 'openai', requestType: 'chat' });
  if (shortcutEntry.handled) return;

  // 吞图：在转发前剥离客户端图片并注入提示（默认禁用）
  applySwallowImagesIfEnabled(req);

  // 隐私脱敏：把提示词里的密钥、密码、邮箱等替换为占位符，响应中自动还原；失败时拦截（fail-closed）
  if (!await require('../../utils/masking/request').applyMaskingOrRespond(req, res, 'openai')) return;

  let { model, messages, temperature, max_tokens, max_completion_tokens, top_p, frequency_penalty, presence_penalty, stop, stream, tools, tool_choice, response_format, n, fusion_preset, prompt_cache_key, service_tier, speed } = req.body;
  // 兼容 max_completion_tokens（新 OpenAI / o 系列）
  if (max_tokens === undefined && max_completion_tokens !== undefined) {
    max_tokens = max_completion_tokens;
  }

  // 注入提示词：Fusion 走独立上游调用，在首条 user 消息前插入 meta user
  if (req.apiUser.injectPrompt && Array.isArray(messages) && (model === 'fusion' || model?.startsWith('fusion'))) {
    openaiAppend(messages, req.apiUser.injectPrompt);
  }

  // 检测 Fusion 模型请求
  if (model === 'fusion' || model?.startsWith('fusion')) {
    if (!req.apiUser.fusionEnabled) {
      Logger.info(`[Chat] Fusion 已禁用，回退到普通模型: key=${req.apiUser.keyName}`);
    } else {
      return await handleFusionRequest(req, res, 'openai');
    }
  }

  // CrewRouter: 有请求名映射时按请求名选择；否则使用 Harness / 默认队列。
  req._requestedModel = req._requestedModel ?? req.body?.model;
  const resolved = await resolveRequestModelQueue(req, req.apiUser, { requestType: 'chat' });
  req._routingMeta = resolved.routing || null;
  const modelQueue = resolved.queue;
  routeTrace.setRouteModelQueue(req, modelQueue, {
    requestedModel: req._requestedModel,
    requestType: 'chat',
    bindingSource: resolved.routing?.binding_source || null,
    boundModel: resolved.routing?.bound_model || null,
  });
  if (resolved.mappingDenied) {
    routeTrace.recordLocalAttempt(req, { stage: 'model', status: 'rejected', httpStatus: 403, errorCode: 'model_access_denied', errorMessage: `Mapped target for request model '${resolved.requestModelName}' is no longer authorized.`, retryable: false });
    return res.status(403).json({ error: { message: `Mapped target for request model '${resolved.requestModelName}' is no longer authorized.`, type: 'permission_error', code: 'model_access_denied', model_ids: modelQueue } });
  }
  if (req.apiUser.modelAuthorization?.deniedModelIds?.length) {
    const deniedIds = req.apiUser.modelAuthorization.deniedModelIds;
    const autoDisabled = deniedIds.some(id => /^virtual\/auto-\d+(?:-[a-z0-9-]+)?$/.test(String(id)));
    if (autoDisabled) {
      routeTrace.recordLocalAttempt(req, { stage: 'model', status: 'rejected', httpStatus: 403, errorCode: 'auto_system_unavailable', errorMessage: '自动组合当前不可用', retryable: false });
      return res.status(403).json({ error: { message: '自动组合当前不可用：自动系统可能已关闭或暂无可路由成员，请重新开启自动系统或调整 API Key 绑定。', type: 'permission_error', code: 'auto_system_unavailable', model_ids: deniedIds } });
    }
    routeTrace.recordLocalAttempt(req, { stage: 'model', status: 'rejected', httpStatus: 403, errorCode: 'model_access_denied', errorMessage: 'One or more API Key model bindings are no longer authorized.', retryable: false });
    return res.status(403).json({ error: { message: 'One or more API Key model bindings are no longer authorized.', type: 'permission_error', code: 'model_access_denied', model_ids: deniedIds } });
  }
  if (!modelQueue.length) {
    routeTrace.recordLocalAttempt(req, { stage: 'model', status: 'rejected', httpStatus: 400, errorCode: 'no_model_selected', errorMessage: 'No model selected.', retryable: false });
    return res.status(400).json({ error: { message: 'No model selected. Please select a model from the model library first.', type: 'invalid_request_error' } });
  }

  Logger.info(
    `[Chat] 收到请求: queue=[${modelQueue.join(',')}], stream=${!!stream}, messages=${messages?.length}` +
    `, source=${resolved.requestSource}` +
    (resolved.harnessOverride ? ', harness_override=1' : ', harness_override=0')
  );

  if (!messages || !Array.isArray(messages)) {
    return res.status(400).json({ error: { message: 'Missing required parameters: messages', type: 'invalid_request_error' } });
  }

  let lastError = null;
  const checkModelRateLimit = createModelRateLimitCheck(req, () =>
    messages.reduce((sum, message) => sum + (message.content?.length || 0), 0) / 4 || 500);

  for (let i = 0; i < modelQueue.length; i++) {
    req._upstreamAttemptContext.modelIdentity = null;
    req._upstreamAttemptContext.quotaModel = null;
    const queueModelId = modelQueue[i];
    const hasMore = i < modelQueue.length - 1;
    const suppressErrorResponse = hasMore;

    const modelConfig = await getModelConfig(queueModelId, req.apiUser.userId);
    if (!modelConfig) {
      Logger.warn(`[Chat] 队列模型未找到 attempt=${i + 1}/${modelQueue.length}: ${queueModelId}`);
      lastError = {
        status: 404,
        body: { error: { message: `Model '${queueModelId}' not found`, type: 'not_found_error' } },
        retryable: false
      };
      routeTrace.recordLocalAttempt(req, { stage: 'model', modelId: queueModelId, status: 'failed', httpStatus: 404, errorCode: 'model_not_found', errorMessage: lastError.body.error.message, retryable: false });
      if (hasMore && lastError.retryable) continue;
      return res.status(404).json(lastError.body);
    }

    // 将 model 解析为上游模型 id（别名→原始id）
    const userRequestedModel = queueModelId;
    req._upstreamAttemptContext.quotaModel = modelConfig;
    model = modelConfig.upstream_model_id || modelConfig.id;

    // TestModel 特殊处理：直接返回固定文本，不调用外部 API
    if (modelConfig.id === 'test-model' || model === 'test-model') {
      Logger.info(`[Chat] TestModel: 直接返回固定文本, stream=${!!stream}`);

      if (stream) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache, no-store');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders();

        const streamChunkId = 'chatcmpl-test-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
        const streamCreated = Math.floor(Date.now() / 1000);
        const chunkSize = 5;
        const delayMs = 30;
        let phase = 'thinking';
        let index = 0;

        const sendChunk = () => {
          if (phase === 'thinking') {
            if (index >= TEST_MODEL_THINKING.length) {
              phase = 'content';
              index = 0;
              setTimeout(sendChunk, delayMs);
              return;
            }

            const chunk = TEST_MODEL_THINKING.slice(index, index + chunkSize);
            index += chunkSize;

            const sseData = JSON.stringify({
              id: streamChunkId,
              object: 'chat.completion.chunk',
              created: streamCreated,
              model: model,
              choices: [{ delta: { reasoning_content: chunk }, index: 0 }]
            });
            res.write(`data: ${sseData}\n\n`);
            setTimeout(sendChunk, delayMs);
          } else {
            if (index >= TEST_MODEL_TEXT.length) {
              const usageData = {
                prompt_tokens: 0,
                completion_tokens: 0,
                total_tokens: 0
              };
              res.write(`data: ${JSON.stringify({ id: streamChunkId, object: 'chat.completion.chunk', created: streamCreated, model: model, choices: [], usage: usageData })}\n\n`);
              res.write('data: [DONE]\n\n');
              res.end();
              return;
            }

            const chunk = TEST_MODEL_TEXT.slice(index, index + chunkSize);
            index += chunkSize;

            const sseData = JSON.stringify({
              id: streamChunkId,
              object: 'chat.completion.chunk',
              created: streamCreated,
              model: model,
              choices: [{ delta: { content: chunk }, index: 0 }]
            });
            res.write(`data: ${sseData}\n\n`);
            setTimeout(sendChunk, delayMs);
          }
        };

        sendChunk();
      } else {
        const response = {
          id: 'chatcmpl-test-' + Date.now(),
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: model,
          choices: [{
            index: 0,
            message: {
              role: 'assistant',
              content: TEST_MODEL_TEXT,
              reasoning_content: TEST_MODEL_THINKING
            },
            finish_reason: 'stop'
          }],
          usage: {
            prompt_tokens: 0,
            completion_tokens: 0,
            total_tokens: 0
          }
        };
        res.json(response);
      }
      return;
    }

    const rateLimitReason = checkModelRateLimit(modelConfig, model);
    if (rateLimitReason) {
      Logger.warn(`[Chat] 速率限制 attempt=${i + 1}/${modelQueue.length}: ${rateLimitReason}, user=${req.apiUser.username}, model=${model}`);
      routeTrace.recordLocalAttempt(req, { stage: 'model', modelId: modelConfig.id || queueModelId, upstreamModel: model, providerId: modelConfig.provider, status: 'rejected', httpStatus: 429, errorClass: 'rate_limited', errorCode: 'rate_limit_exceeded', errorMessage: rateLimitReason, retryable: false });
      return res.status(429).json({ error: { message: rateLimitReason, type: 'rate_limit_error' } });
    }
    const pluginRateLimited = await checkPluginRateLimit(req, modelConfig, model);
    if (pluginRateLimited) {
      Logger.warn(`[Chat] 插件限流 attempt=${i + 1}/${modelQueue.length}: ${pluginRateLimited.reason}, user=${req.apiUser.username}, model=${model}`);
      if (pluginRateLimited.retryAfter !== null) res.setHeader('Retry-After', String(pluginRateLimited.retryAfter));
      return res.status(pluginRateLimited.status).json({ error: { message: pluginRateLimited.reason, type: 'rate_limit_error' } });
    }

    const provider = await getProviderForRequest(modelConfig.provider);
    if (!provider) {
      Logger.warn(`[Chat] 供应商未配置 attempt=${i + 1}/${modelQueue.length}: ${modelConfig.provider}`);
      lastError = { status: 500, body: { error: { message: 'Provider not configured', type: 'server_error' } }, retryable: true };
      routeTrace.recordLocalAttempt(req, { stage: 'model', modelId: modelConfig.id || queueModelId, upstreamModel: model, providerId: modelConfig.provider, status: 'failed', httpStatus: 500, errorCode: 'provider_not_configured', errorMessage: 'Provider not configured', retryable: true });
      if (hasMore && lastError.retryable) continue;
      return res.status(500).json(lastError.body);
    }

    let result;
    let providerWithKey = provider;

    let body = { messages, temperature, max_tokens, top_p, frequency_penalty, presence_penalty, stop };

    if (tools !== undefined) body.tools = tools;
    if (tool_choice !== undefined) body.tool_choice = tool_choice;
    if (response_format !== undefined) body.response_format = response_format;
    if (n !== undefined) body.n = n;
    if (max_completion_tokens !== undefined) body.max_completion_tokens = max_completion_tokens;
    if (req.body.seed !== undefined) body.seed = req.body.seed;
    if (req.body.logit_bias !== undefined) body.logit_bias = req.body.logit_bias;
    if (req.body.user !== undefined) body.user = req.body.user;
    if (req.body.stream_options !== undefined) body.stream_options = req.body.stream_options;
    if (prompt_cache_key !== undefined) body.prompt_cache_key = prompt_cache_key;
    if (service_tier !== undefined) body.service_tier = service_tier;
    if (speed !== undefined) body.speed = speed;
    if (modelConfig.forward_reasoning_effort && req.body.reasoning_effort !== undefined) {
      body.reasoning_effort = req.body.reasoning_effort;
    }
    body = bridgeRequest('openai', body, { quirks: protocolBridge.getDialectCapability('openai').quirks });

    req.apiUser._inputPrice = modelConfig.input_price_per_1k_tokens || 0;
    req.apiUser._outputPrice = modelConfig.output_price_per_1k_tokens || 0;

    const uptimeModelId = modelConfig.id || userRequestedModel;
    const routeParameters = modelRouteParameters(req, modelConfig.id, 'openai');
    const liveCallStart = Date.now();

    try {
      const chatEndpoints = endpointCandidatesFor(provider, 'chat');
      Logger.info(`[Chat] 转发到上游 attempt=${i + 1}/${modelQueue.length}: provider=${provider.id}(${provider.name}), format=${provider.format}, url=${cleanBaseUrl(provider.base_url)}, endpoints=${chatEndpoints.length}, model=${model}, keys=${normalizeProviderKeyEntries(provider).length || 1}`);
      if (chatEndpoints.length === 0) {
        throw Object.assign(new Error(`Provider format ${provider.format} is unsupported for Chat Completions.`), {
          code: 'unsupported_provider_format',
          status: 501
        });
      }
      recordRequestModelBindingUse(req.apiUser, resolved);
      result = await runWithEndpointFallback(provider, req, res, suppressErrorResponse, 'chat', async (pwk, keyOpts) => {
        providerWithKey = pwk;
        const proxyOpts = { routeParameters, suppressErrorResponse: keyOpts.suppressErrorResponse, hasMoreEndpoints: keyOpts.hasMoreEndpoints };
        if (pwk.format === 'gemini' || providerExtensionRegistry.isRegisteredFormat(pwk.format)) {
          return proxyViaBridge({
            provider: pwk,
            model,
            body,
            sourceDialect: 'openai',
            clientDialect: 'openai',
            stream: !!stream,
            res,
            req,
            options: { ...proxyOpts, requestType: 'chat', scrubPrompt: req.apiUser?.injectPrompt || '' }
          });
        }
        if (pwk.format === 'responses') {
          return proxyChatToResponses(pwk, model, body, !!stream, res, req, proxyOpts);
        }
        if (pwk.format === 'anthropic') {
          return proxyAnthropic(pwk, model, body, !!stream, res, req, proxyOpts);
        }
        return proxyOpenAI(pwk, model, body, !!stream, res, req, proxyOpts);
      });
    } catch (error) {
      Logger.error(`[Chat] 上游代理错误 attempt=${i + 1}/${modelQueue.length}: provider=${provider.id}(${provider.name}), url=${cleanBaseUrl(provider.base_url)}, model=${model}, error=${error.message}, stack=${error.stack}`);
      recordModelCall(uptimeModelId, false);
      recordLiveCallTest(uptimeModelId, { ok: false, latency_ms: Date.now() - liveCallStart, error: error.message });
      lastError = buildUpstreamExceptionError(error, 'openai');
      routeTrace.setRouteOutcome(req, { status: 'failed', httpStatus: lastError.status, selectedModel: queueModelId, providerId: provider?.id || null, errorCode: lastError.body?.error?.code || error?.code || null, errorMessage: lastError.body?.error?.message || error?.message || null });
      const willRetry = hasMore && !res.headersSent && canRetryUpstreamError(error, req._upstreamAttemptContext);
      captureCallError(req, {
        modelId: uptimeModelId, providerId: provider?.id, requestType: 'chat',
        status: lastError.status, error, latencyMs: Date.now() - liveCallStart, isFinal: !willRetry
      });
      if (res.headersSent) return;
      if (willRetry) {
        markSessionFailureForQueue(req, resolved, queueModelId);
        Logger.warn(`[Chat] 队列回退 attempt=${i + 1}/${modelQueue.length} model=${queueModelId} reason=exception`);
        continue;
      }
      return res.status(lastError.status).json(lastError.body);
    }

    if (isProxyErrorResult(result)) {
      recordModelCall(uptimeModelId, false);
      recordLiveCallTest(uptimeModelId, { ok: false, latency_ms: Date.now() - liveCallStart, error: `HTTP ${result.status}` });
      lastError = { status: result.status, body: result.body, retryable: result.retryable };
      routeTrace.setRouteOutcome(req, { status: 'failed', httpStatus: result.status, selectedModel: queueModelId, providerId: provider?.id || null, errorCode: routeTrace.errorCodeFromBody(result.body), errorMessage: routeTrace.errorMessageFromBody(result.body) });
      const willRetry = hasMore && result.retryable && !res.headersSent;
      captureCallError(req, {
        modelId: uptimeModelId, providerId: provider?.id, requestType: 'chat',
        status: result.status, body: result.body, latencyMs: Date.now() - liveCallStart, isFinal: !willRetry
      });
      if (res.headersSent) return;
      if (hasMore && result.retryable) {
        markSessionFailureForQueue(req, resolved, queueModelId);
        Logger.warn(`[Chat] 队列回退 attempt=${i + 1}/${modelQueue.length} model=${queueModelId} status=${result.status}`);
        continue;
      }
      return res.status(result.status || 502).json(result.body);
    }

    if (!result) {
      const sentError = res._upstreamProxyError;
      recordModelCall(uptimeModelId, false);
      recordLiveCallTest(uptimeModelId, { ok: false, latency_ms: Date.now() - liveCallStart, error: sentError ? `HTTP ${sentError.status}` : 'upstream_error' });
      captureCallError(req, {
        modelId: uptimeModelId, providerId: provider?.id, requestType: 'chat',
        status: sentError?.status || 502,
        body: sentError?.body || { error: { message: 'upstream_error', type: 'server_error' } },
        latencyMs: Date.now() - liveCallStart, isFinal: true
      });
      // 已写入响应（非 suppress 路径）
      return;
    }

    recordModelCall(uptimeModelId, true);
    recordLiveCallTest(uptimeModelId, {
      ok: true,
      latency_ms: Date.now() - liveCallStart,
      promptTokens: result.promptTokens,
      completionTokens: result.completionTokens
    });

    // 倍率计费：按实际成功的模型计费
    const totalTokens = (result.promptTokens || 0) + (result.completionTokens || 0);
    let weightedTokens = 0;
    let equivalentRequests = 0;
    let imageTokens = 0;
    let pointsCost = 0;
    if (totalTokens > 0) {
      const calculated = calculateCost(withProviderMultiplier(modelConfig, provider), result, req.body);
      weightedTokens = calculated.weightedTokens;
      equivalentRequests = calculated.equivalentRequests;
      imageTokens = calculated.imageTokens;
      pointsCost = calculated.pointsCost;
    }

    if (pointsCost > 0 || totalTokens > 0) {
      try {
        // billing:calculate 钩子可调整单次扣费（倍率/固定额/重写）
        const adjustedPointsCost = await adjustBillingCost(weightedTokens, pointsCost, {
          userId: req.apiUser.userId,
          teamId: req.apiUser.teamId,
          model: modelConfig.id || userRequestedModel,
          provider: provider?.id || null,
          requestType: 'chat',
        });
        // stats:record 钩子可附加统计维度（写入 usage_records.plugin_meta）
        const pluginMeta = await buildUsagePluginMeta({
          userId: req.apiUser.userId,
          model: modelConfig.id || userRequestedModel,
          provider: provider?.id || null,
          requestType: 'chat',
          apiKeyId: req.apiUser.keyId,
        }, req.body.messages ?? req.body.input, req.body.system ?? req.body.instructions, req);

        const localModelId = modelConfig.id || userRequestedModel;
        const latencyMs = Date.now() - liveCallStart;
        const usageResult = await recordUsageAndDeduct({ oauthActor: req.apiUser, pool, usageQuery: `INSERT INTO usage_records (user_id, model_id, api_key_id, tokens_used, prompt_tokens, completion_tokens,
           cached_tokens, weighted_tokens, provider_id, request_type, messages, response, cost, latency_ms, ip_address, request_source, user_agent, plugin_meta, requested_model, resolved_model, response_model, ${USAGE_METRIC_COLUMNS})
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, ${usageMetricPlaceholders(22)}) RETURNING id`, usageValues: [req.apiUser.userId, localModelId, req.apiUser.keyId, totalTokens,
           result.promptTokens || 0, result.completionTokens || 0,
           result.cachedTokens || 0, weightedTokens,
           provider?.id || null, 'chat', JSON.stringify(redactMediaForStorage(messages)), result.content || null, 0,
           latencyMs, clientIp(req), clientMetaFromReq(req).requestSource, clientMetaFromReq(req).userAgent,
           pluginMeta, ...modelIdentityValues(req), ...usageMetricValues(result.metrics)], userId: req.apiUser.userId, weightedTokens, equivalentRequests, imageTokens, pointsCost: adjustedPointsCost });
        if (!usageResult.ok) throw new Error(usageResult.error || '用量记录与扣款失败');
        await settleBillingBudget(req._billingReservation, {
          userId: req.apiUser.userId,
          teamId: req.apiUser.teamId,
          model: modelConfig.id || userRequestedModel,
          provider: provider?.id || null,
          requestType: 'chat',
        }, adjustedPointsCost);
        req._usageRecordId = usageResult.id || null;
        routeTrace.attachRouteUsage(req, usageResult.id);
        routeTrace.setRouteOutcome(req, { status: 'success', selectedModel: localModelId, providerId: provider?.id || null, usageRecordId: usageResult.id, ttftMs: result?.metrics?.ttftMs });
        void require('../../utils/api-key-governance').settleGovernanceForRequest(req).catch(() => {});
        recordQuotaData(req.apiUser.userId, localModelId, totalTokens, weightedTokens, usageResult.pointsToDeduct);
      } catch (err) {
        Logger.error('[用量记录] 错误:', err);
        if (err.billingFailure) {
          if (!res.headersSent) return res.status(500).json({ error: { message: 'Billing failed; request was not charged.', type: 'server_error' } });
          res.destroy(err);
          return;
        }
      }
    }
    return;
  }

  if (lastError && !res.headersSent) {
    return res.status(lastError.status || 502).json(lastError.body);
  }
}

// 客户端可发现的模型：已配置队列 + 请求名映射 + Harness 绑定。
// 映射名与真实模型 id 分开标注，客户端据此知道某个名称会被改路由到哪个模型。
function collectDiscoverableKeyModels(apiUser, { includeFusion = false } = {}) {
  const entries = [];
  const push = (id, extra = {}) => {
    const value = String(id || '').trim();
    if (!value) return;
    entries.push({ id: value, ...extra });
  };
  if (includeFusion) push('fusion');
  for (const id of Array.isArray(apiUser?.modelQueue) ? apiUser.modelQueue : []) push(id);
  push(apiUser?.currentModelId);
  const denied = new Set(apiUser?.modelAuthorization?.deniedModelIds || []);
  for (const id of Object.values(apiUser?.harnessModels || {})) {
    if (!entries.some(entry => entry.id === String(id))) push(id, { mappedFromHarness: true });
  }
  for (const binding of apiUser?.requestModelBindings || []) {
    if (!binding?.requestModelName) continue;
    if (entries.some(entry => entry.id === binding.requestModelName)) continue;
    const key = JSON.stringify([binding.harness || null, binding.requestModelName]);
    const mappingDenied = (apiUser?.modelAuthorization?.deniedRequestModelBindings || []).includes(key) || denied.has(String(binding.modelId));
    push(binding.requestModelName, {
      requestModelBinding: { harness: binding.harness || null, model_id: binding.modelId, authorized: !mappingDenied },
    });
  }
  return entries;
}

module.exports = {
  handleChatCompletion,
  collectDiscoverableKeyModels,
};
