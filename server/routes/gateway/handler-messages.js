'use strict';
const routeTrace = require('../../utils/gateway-route-trace');

// 网关实现：AUTO_MODE_SAFEGUARDS_BETA, autoModeSafeguardsRequested, sendSafeguardsUnsupported, handleAnthropicMessage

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
const wireShapes = require('../../protocol/wire-shapes');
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

const { adjustBillingCost } = require('./billing-hook');
const { proxyAnthropicToAnthropic, proxyOpenAIToAnthropic } = require('./bridge-anthropic');
const { handleFusionRequest } = require('./handler-fusion');
const { captureCallError, modelIdentityValues } = require('./identity');
const { runWithEndpointFallback } = require('./key-fallback');
const { TEST_MODEL_TEXT, refreshApiUserForRequest, resolveModelQueueForRequest, recordRequestModelBindingUse, markSessionFailureForQueue } = require('./model-queue');
const { resolveRequestModelQueue } = require('./model-resolution');
const { modelRouteParameters } = require('./route-parameters');
const { buildUsagePluginMeta, getModelConfig, getProviderForRequest } = require('./providers');
const { proxyViaBridge } = require('./proxy-bridge');
const { createModelRateLimitCheck, checkPluginRateLimit } = require('./rate-limit');
const { buildUpstreamExceptionError, isProxyErrorResult } = require('./upstream');

// Claude Code auto 模式服务端安全检查：请求携带 safeguards 字段与 dangerous-tool-use beta。
// 只有原生 Anthropic 上游能原样承载；其余上游按官方契约返回点名 safeguards 的 400，
// 客户端会据此去掉该字段与 beta 重试，并回退到本地分类（绝不静默剥离或伪造裁决）。
const AUTO_MODE_SAFEGUARDS_BETA = 'dangerous-tool-use-2026-09-03';

function autoModeSafeguardsRequested(req) {
  if (Object.prototype.hasOwnProperty.call(req.body || {}, 'safeguards')) return true;
  const beta = req.headers?.['anthropic-beta'];
  const value = Array.isArray(beta) ? beta.join(',') : String(beta || '');
  return value.split(',').some(part => part.trim() === AUTO_MODE_SAFEGUARDS_BETA);
}

function sendSafeguardsUnsupported(res, provider) {
  Logger.warn(`[Anthropic] 拒绝 safeguards 请求: provider=${provider?.id || '-'}, format=${provider?.format || 'openai'}`);
  return res.status(400).json({
    type: 'error',
    error: {
      type: 'invalid_request_error',
      message: 'The `safeguards` request field is not supported for the selected upstream provider. Retry without `safeguards` and without the dangerous-tool-use-2026-09-03 beta to use local classification.'
    }
  });
}

async function handleAnthropicMessage(req, res) {
  if (!await refreshApiUserForRequest(req, res)) return;
  if (!Object.prototype.hasOwnProperty.call(req, '_requestedModel')) req._requestedModel = req.body?.model;
  req._upstreamAttemptContext = { ...req._upstreamAttemptContext, signal: req._requestLifecycle?.signal, requestedModel: req._requestedModel };
  const safeguardsAtEntry = autoModeSafeguardsRequested(req);
  const { tryHandleCrewRouterCommand } = require('../../utils/crewrouter-command');
  // 本地合成回复没有 safeguard_results，带 safeguards 时跳过拦截，交给后续的官方 400 契约。
  if (!safeguardsAtEntry && await tryHandleCrewRouterCommand(req, res)) return;

  // 插件 gateway:requestReceived 钩子：可改写请求体或短路直接响应
  if (pluginHooks.hasSubscribers('gateway:requestReceived')) {
    const out = await pluginHooks.apply('gateway:requestReceived', { body: req.body }, { model: req.body?.model || null, requestType: 'anthropic' });
    if (out?.shortCircuit) return res.status(out.status || 200).json(out.body ?? {});
    if (out?.body !== undefined) req.body = out.body;
  }
  const requestExtensions = await require('./plugin-pipeline').applyGatewayRequestExtensions(req, { model: req.body?.model || null, requestType: 'anthropic' });
  if (requestExtensions?.blocked) {
    for (const [header, value] of Object.entries(requestExtensions.headers || {})) { try { res.setHeader(header, value); } catch {} }
    return res.status(requestExtensions.status || 400).json(requestExtensions.body ?? {});
  }
  const shortcutEntry = await require('./shortcut-entry').applyShortcutEntry(req, res, { protocol: 'anthropic', requestType: 'anthropic' });
  if (shortcutEntry.handled) return;
  const safeguardsRequested = safeguardsAtEntry || autoModeSafeguardsRequested(req);

  // 吞图：在转发前剥离客户端图片并注入提示（默认禁用）
  applySwallowImagesIfEnabled(req);

  // 隐私脱敏：把提示词里的密钥、密码、邮箱等替换为占位符，响应中自动还原；失败时拦截（fail-closed）
  if (!await require('../../utils/masking/request').applyMaskingOrRespond(req, res, 'anthropic')) return;

  let { model, messages, system, max_tokens, stream, temperature, top_p, top_k, stop_sequences, tools, tool_choice, response_format, thinking, metadata, output_config, service_tier, cache_control, container, inference_geo } = req.body;

  // 注入提示词：插入 Anthropic messages 首条 user 前；无配置时请求保持原样
  if (req.apiUser.injectPrompt) {
    messages = anthropicMessageAppend([...(messages || [])], req.apiUser.injectPrompt);
    req.body.messages = messages;
  }

  Logger.info(`[Anthropic] 收到请求: model=${model}, stream=${!!stream}, messages=${messages?.length}`);

  // 检测 Fusion 模型请求
  if ((model === 'fusion' || model?.startsWith('fusion')) && req.apiUser.fusionEnabled) {
    // Fusion 固定转 OpenAI 协议，无法承载 safeguards 字段
    if (safeguardsRequested) return sendSafeguardsUnsupported(res);
    // 将 Anthropic 格式的 messages 转换为 OpenAI 格式（如果需要）
    // 注意：吞图已剥离 image 块；此处文本化时忽略非 text 块
    const fusionMessages = [];
    if (system) {
      fusionMessages.push({ role: 'system', content: typeof system === 'string' ? system : system.map(b => b.text || '').join('') });
    }
    for (const m of (messages || [])) {
      fusionMessages.push({
        role: m.role,
        content: typeof m.content === 'string' ? m.content : (Array.isArray(m.content) ? m.content.map(b => b.text || '').join('') : '')
      });
    }

    // 重新构造请求体给 Fusion 处理器（保留工具调用相关字段）
    req.body = {
      model: 'fusion',
      messages: fusionMessages,
      temperature,
      max_tokens,
      stream
    };
    if (tools !== undefined) req.body.tools = tools;
    if (tool_choice !== undefined) req.body.tool_choice = tool_choice;
    if (response_format !== undefined) req.body.response_format = response_format;
    if (metadata !== undefined) req.body.metadata = metadata;

    return await handleFusionRequest(req, res, 'anthropic');
  }

  // CrewRouter: 请求名映射按 Harness 专属优先、通用次之；无匹配时沿用原有路由。
  req._requestedModel = req._requestedModel ?? req.body?.model;
  const resolved = await resolveRequestModelQueue(req, req.apiUser, { requestType: 'anthropic' });
  req._routingMeta = resolved.routing || null;
  const modelQueue = resolved.queue;
  routeTrace.setRouteModelQueue(req, modelQueue, {
    requestedModel: req._requestedModel,
    requestType: 'anthropic',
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
      return res.status(403).json({ type: 'error', error: { type: 'auto_system_unavailable', message: '自动组合当前不可用：自动系统可能已关闭或暂无可路由成员，请重新开启自动系统或调整 API Key 绑定。', model_ids: deniedIds } });
    }
    routeTrace.recordLocalAttempt(req, { stage: 'model', status: 'rejected', httpStatus: 403, errorCode: 'model_access_denied', errorMessage: 'One or more API Key model bindings are no longer authorized.', retryable: false });
    return res.status(403).json({ error: { message: 'One or more API Key model bindings are no longer authorized.', type: 'permission_error', code: 'model_access_denied', model_ids: deniedIds } });
  }
  if (!modelQueue.length) {
    routeTrace.recordLocalAttempt(req, { stage: 'model', status: 'rejected', httpStatus: 400, errorCode: 'no_model_selected', errorMessage: 'No model selected.', retryable: false });
    return res.status(400).json({ type: 'error', error: { type: 'invalid_request_error', message: 'No model selected. Please select a model from the model library first.' } });
  }

  if (!messages || !Array.isArray(messages)) {
    return res.status(400).json({ type: 'error', error: { type: 'invalid_request_error', message: 'Missing required parameters: messages' } });
  }

  if (!max_tokens && max_tokens !== 0) {
    return res.status(400).json({ type: 'error', error: { type: 'invalid_request_error', message: 'Missing required parameter: max_tokens' } });
  }

  Logger.info(
    `[Anthropic] 收到请求: queue=[${modelQueue.join(',')}], stream=${!!stream}, messages=${messages?.length}` +
    `, source=${resolved.requestSource}` +
    (resolved.harnessOverride ? ', harness_override=1' : ', harness_override=0')
  );

  let lastError = null;
  const checkModelRateLimit = createModelRateLimitCheck(req, () =>
    messages.reduce((sum, message) => sum + (typeof message.content === 'string' ? message.content.length : 0), 0) / 4 || 500);
  // 前向兼容：透传客户端所有顶层字段，仅覆盖网关自己拥有的字段（model/stream/response_format）。
  // 这样 Claude Code 新增的能力字段（如 safeguards、context_management、speed）不会被静默丢弃。
  const anthropicBody = { ...(req.body && typeof req.body === 'object' ? req.body : {}) };
  delete anthropicBody.model;           // 上游模型由 Key 绑定队列决定
  delete anthropicBody.stream;          // 由各代理函数按 attempt 设置
  delete anthropicBody.response_format; // 本路由上的 OpenAI 兼容别名，不是 Anthropic 字段
  anthropicBody.messages = messages;
  if (system !== undefined) anthropicBody.system = system; else delete anthropicBody.system;
  if (max_tokens !== undefined) anthropicBody.max_tokens = max_tokens;

  for (let i = 0; i < modelQueue.length; i++) {
    req._upstreamAttemptContext.modelIdentity = null;
    req._upstreamAttemptContext.quotaModel = null;
    const queueModelId = modelQueue[i];
    const hasMore = i < modelQueue.length - 1;
    const suppressErrorResponse = hasMore;

    const modelConfig = await getModelConfig(queueModelId, req.apiUser.userId);
    if (!modelConfig) {
      Logger.warn(`[Anthropic] 队列模型未找到 attempt=${i + 1}/${modelQueue.length}: ${queueModelId}`);
      lastError = {
        status: 404,
        body: { type: 'error', error: { type: 'not_found_error', message: `Model '${queueModelId}' not found` } },
        retryable: false
      };
      routeTrace.recordLocalAttempt(req, { stage: 'model', modelId: queueModelId, status: 'failed', httpStatus: 404, errorCode: 'model_not_found', errorMessage: lastError.body.error.message, retryable: false });
      if (hasMore && lastError.retryable) continue;
      return res.status(404).json(lastError.body);
    }

    model = modelConfig.upstream_model_id || modelConfig.id;

    // TestModel 特殊处理
    if (modelConfig.id === 'test-model' || model === 'test-model') {
      // 固定文本回复没有 safeguard_results，按官方契约拒绝
      if (safeguardsRequested) return sendSafeguardsUnsupported(res);
      Logger.info(`[Anthropic] TestModel: 直接返回固定文本, stream=${!!stream}`);

      if (stream) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache, no-store');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders();

        const responseId = `msg_test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const writeAnthropicEvent = (obj) => {
          res.write(`event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n\n`);
        };

        writeAnthropicEvent({
          type: 'message_start',
          message: {
            id: responseId,
            type: 'message',
            role: 'assistant',
            content: [],
            model: model,
            stop_reason: null,
            stop_sequence: null,
            usage: wireShapes.anthropicUsage(null)
          }
        });

        writeAnthropicEvent({
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' }
        });

        const chunkSize = 5;
        const delayMs = 30;
        let index = 0;

        const sendChunk = () => {
          if (index >= TEST_MODEL_TEXT.length) {
            writeAnthropicEvent({ type: 'content_block_stop', index: 0 });
            writeAnthropicEvent({
              type: 'message_delta',
              delta: { stop_reason: 'end_turn', stop_sequence: null },
              usage: wireShapes.anthropicUsage(null)
            });
            writeAnthropicEvent({ type: 'message_stop' });
            res.end();
            return;
          }

          const chunk = TEST_MODEL_TEXT.slice(index, index + chunkSize);
          index += chunkSize;

          writeAnthropicEvent({
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: chunk }
          });

          setTimeout(sendChunk, delayMs);
        };

        sendChunk();
      } else {
        res.json({
          id: `msg_test_${Date.now()}`,
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: TEST_MODEL_TEXT }],
          model: model,
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: wireShapes.anthropicUsage(null)
        });
      }
      return;
    }

    const rateLimitReason = checkModelRateLimit(modelConfig, model);
    if (rateLimitReason) {
      Logger.warn(`[Anthropic] 速率限制 attempt=${i + 1}/${modelQueue.length}: ${rateLimitReason}, model=${model}`);
      return res.status(429).json({ type: 'error', error: { type: 'rate_limit_error', message: rateLimitReason } });
    }
    const pluginRateLimited = await checkPluginRateLimit(req, modelConfig, model);
    if (pluginRateLimited) {
      Logger.warn(`[Anthropic] 插件限流 attempt=${i + 1}/${modelQueue.length}: ${pluginRateLimited.reason}, model=${model}`);
      if (pluginRateLimited.retryAfter !== null) res.setHeader('Retry-After', String(pluginRateLimited.retryAfter));
      return res.status(pluginRateLimited.status).json({ type: 'error', error: { type: 'rate_limit_error', message: pluginRateLimited.reason } });
    }

    const provider = await getProviderForRequest(modelConfig.provider);
    if (!provider) {
      Logger.warn(`[Anthropic] 供应商未配置 attempt=${i + 1}/${modelQueue.length}: ${modelConfig.provider}`);
      lastError = { status: 500, body: { type: 'error', error: { type: 'api_error', message: 'Provider not configured' } }, retryable: true };
      routeTrace.recordLocalAttempt(req, { stage: 'model', modelId: modelConfig.id || queueModelId, upstreamModel: model, providerId: modelConfig.provider, status: 'failed', httpStatus: 500, errorCode: 'provider_not_configured', errorMessage: 'Provider not configured', retryable: true });
      if (hasMore && lastError.retryable) continue;
      return res.status(500).json(lastError.body);
    }

    // 非原生 Anthropic 上游无法承载 safeguards，按官方契约返回点名 safeguards 的 400。
    // safeguards 请求只允许停留在 Anthropic 端点上，绝不回退到 OpenAI 端点。
    if (safeguardsRequested && !endpointCandidatesFor(provider, 'anthropic').some(e => e.format === 'anthropic')) {
      return sendSafeguardsUnsupported(res, provider);
    }

    let result;
    let providerWithKey = provider;

    req.apiUser._inputPrice = modelConfig.input_price_per_1k_tokens || 0;
    req.apiUser._outputPrice = modelConfig.output_price_per_1k_tokens || 0;

    const routeParameters = modelRouteParameters(req, modelConfig.id, 'anthropic');
    req._upstreamAttemptContext.quotaModel = modelConfig;
    const liveCallStart = Date.now();
    try {
      const messagesEndpoints = endpointCandidatesFor(provider, 'anthropic')
        .filter(e => !safeguardsRequested || e.format === 'anthropic');
      Logger.info(`[Anthropic] 转发到上游 attempt=${i + 1}/${modelQueue.length}: provider=${provider.id}(${provider.name}), format=${provider.format}, url=${cleanBaseUrl(provider.base_url)}, endpoints=${messagesEndpoints.length}, model=${model}, keys=${normalizeProviderKeyEntries(provider).length || 1}`);
      if (messagesEndpoints.length === 0) {
        throw Object.assign(new Error(`Provider format ${provider.format} is unsupported for Anthropic Messages.`), {
          code: 'unsupported_provider_format',
          status: 501
        });
      }
      recordRequestModelBindingUse(req.apiUser, resolved);
      result = await runWithEndpointFallback(
        provider, req, res, suppressErrorResponse, 'anthropic',
        async (pwk, keyOpts) => {
          providerWithKey = pwk;
          const proxyOpts = { routeParameters, suppressErrorResponse: keyOpts.suppressErrorResponse, hasMoreEndpoints: keyOpts.hasMoreEndpoints };
          if (pwk.format === 'gemini' || providerExtensionRegistry.isRegisteredFormat(pwk.format)) {
            return proxyViaBridge({
              provider: pwk,
              model,
              body: anthropicBody,
              sourceDialect: 'anthropic',
              clientDialect: 'anthropic',
              stream: !!stream,
              res,
              req,
              options: { ...proxyOpts, requestType: 'anthropic', scrubPrompt: req.apiUser?.injectPrompt || '' }
            });
          }
          if (pwk.format === 'responses') {
            const error = new Error(`Provider format ${pwk.format} is unsupported for Anthropic Messages.`);
            error.code = 'unsupported_provider_format';
            error.status = 501;
            throw error;
          }
          if (pwk.format === 'anthropic') {
            return proxyAnthropicToAnthropic(pwk, model, anthropicBody, !!stream, res, req, proxyOpts);
          }
          return proxyOpenAIToAnthropic(pwk, model, anthropicBody, !!stream, res, req, proxyOpts);
        },
        safeguardsRequested ? (e => e.format === 'anthropic') : null
      );
    } catch (error) {
      Logger.error(`[Anthropic] 上游代理错误 attempt=${i + 1}/${modelQueue.length}: provider=${provider.id}(${provider.name}), model=${model}, error=${error.message}`);
      recordModelCall(modelConfig.id || model, false);
      recordLiveCallTest(modelConfig.id || model, { ok: false, latency_ms: Date.now() - liveCallStart, error: error.message });
      lastError = buildUpstreamExceptionError(error, 'anthropic');
      routeTrace.setRouteOutcome(req, { status: 'failed', httpStatus: lastError.status, selectedModel: queueModelId, providerId: provider?.id || null, errorCode: lastError.body?.error?.code || error?.code || null, errorMessage: lastError.body?.error?.message || error?.message || null });
      const willRetry = hasMore && !res.headersSent && canRetryUpstreamError(error, req._upstreamAttemptContext);
      captureCallError(req, {
        modelId: modelConfig.id || model, providerId: provider?.id, requestType: 'anthropic',
        status: lastError.status, error, latencyMs: Date.now() - liveCallStart, isFinal: !willRetry
      });
      if (res.headersSent) return;
      if (willRetry) {
        markSessionFailureForQueue(req, resolved, queueModelId);
        Logger.warn(`[Anthropic] 队列回退 attempt=${i + 1}/${modelQueue.length} model=${queueModelId} reason=exception`);
        continue;
      }
      return res.status(lastError.status).json(lastError.body);
    }

    if (isProxyErrorResult(result)) {
      recordModelCall(modelConfig.id || model, false);
      recordLiveCallTest(modelConfig.id || model, { ok: false, latency_ms: Date.now() - liveCallStart, error: `HTTP ${result.status}` });
      lastError = { status: result.status, body: result.body, retryable: result.retryable };
      routeTrace.setRouteOutcome(req, { status: 'failed', httpStatus: result.status, selectedModel: queueModelId, providerId: provider?.id || null, errorCode: routeTrace.errorCodeFromBody(result.body), errorMessage: routeTrace.errorMessageFromBody(result.body) });
      const willRetry = hasMore && result.retryable && !res.headersSent;
      captureCallError(req, {
        modelId: modelConfig.id || model, providerId: provider?.id, requestType: 'anthropic',
        status: result.status, body: result.body, latencyMs: Date.now() - liveCallStart, isFinal: !willRetry
      });
      if (res.headersSent) return;
      if (hasMore && result.retryable) {
        markSessionFailureForQueue(req, resolved, queueModelId);
        Logger.warn(`[Anthropic] 队列回退 attempt=${i + 1}/${modelQueue.length} model=${queueModelId} status=${result.status}`);
        continue;
      }
      return res.status(result.status || 502).json(result.body);
    }

    if (!result) {
      const sentError = res._upstreamProxyError;
      recordModelCall(modelConfig.id || model, false);
      recordLiveCallTest(modelConfig.id || model, { ok: false, latency_ms: Date.now() - liveCallStart, error: sentError ? `HTTP ${sentError.status}` : 'upstream_error' });
      captureCallError(req, {
        modelId: modelConfig.id || model, providerId: provider?.id, requestType: 'anthropic',
        status: sentError?.status || 502,
        body: sentError?.body || { type: 'error', error: { type: 'api_error', message: 'upstream_error' } },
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
        const adjustedPointsCost = await adjustBillingCost(weightedTokens, pointsCost, {
          userId: req.apiUser.userId,
          teamId: req.apiUser.teamId,
          model: modelConfig.id || queueModelId,
          provider: provider?.id || null,
          requestType: 'anthropic',
        });
        const pluginMeta = await buildUsagePluginMeta({
          userId: req.apiUser.userId,
          model: modelConfig.id || queueModelId,
          provider: provider?.id || null,
          requestType: 'anthropic',
          apiKeyId: req.apiUser.keyId,
        }, req.body.messages ?? req.body.input, req.body.system ?? req.body.instructions, req);

        const localModelId = modelConfig.id || queueModelId;
        const latencyMs = Date.now() - liveCallStart;
        const usageResult = await recordUsageAndDeduct({ oauthActor: req.apiUser, pool, usageQuery: `INSERT INTO usage_records (user_id, model_id, api_key_id, tokens_used, prompt_tokens, completion_tokens,
           cached_tokens, weighted_tokens, provider_id, request_type, messages, response, cost, latency_ms, ip_address, request_source, user_agent, plugin_meta, requested_model, resolved_model, response_model, ${USAGE_METRIC_COLUMNS})
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, ${usageMetricPlaceholders(22)}) RETURNING id`, usageValues: [req.apiUser.userId, localModelId, req.apiUser.keyId, totalTokens,
           result.promptTokens || 0, result.completionTokens || 0,
           result.cachedTokens || 0, weightedTokens,
           provider?.id || null, 'anthropic', JSON.stringify(redactMediaForStorage(messages)), result.content || null, 0,
           latencyMs, clientIp(req), clientMetaFromReq(req).requestSource, clientMetaFromReq(req).userAgent,
           pluginMeta, ...modelIdentityValues(req), ...usageMetricValues(result.metrics)], userId: req.apiUser.userId, weightedTokens, equivalentRequests, imageTokens, pointsCost: adjustedPointsCost });
        if (!usageResult.ok) throw new Error(usageResult.error || '用量记录与扣款失败');
        req._usageRecordId = usageResult.id || null;
        routeTrace.attachRouteUsage(req, usageResult.id);
        routeTrace.setRouteOutcome(req, { status: 'success', selectedModel: localModelId, providerId: provider?.id || null, usageRecordId: usageResult.id, ttftMs: result?.metrics?.ttftMs });
        void require('../../utils/api-key-governance').settleGovernanceForRequest(req).catch(() => {});
        recordQuotaData(req.apiUser.userId, localModelId, totalTokens, weightedTokens, usageResult.pointsToDeduct);
      } catch (err) {
        Logger.error('[Anthropic 用量记录] 错误:', err);
        if (err.billingFailure) {
          if (!res.headersSent) return res.status(500).json({ type: 'error', error: { type: 'api_error', message: 'Billing failed; request was not charged.' } });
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

module.exports = {
  AUTO_MODE_SAFEGUARDS_BETA,
  autoModeSafeguardsRequested,
  sendSafeguardsUnsupported,
  handleAnthropicMessage,
};
