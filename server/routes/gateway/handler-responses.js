'use strict';
const routeTrace = require('../../utils/gateway-route-trace');

// 网关实现：handleResponses

const { sendGenerationFailure } = require('../../utils/generation-failure');
const Logger = require('../../logger');
const { recordModelCall } = require('../../utils/model-uptime');
const { recordLiveCallTest } = require('../../utils/model-test');
const {
  isHarnessSource,
  normalizeRequestSource,
} = require('../../utils/request-source');
const { buildInjectedPrompt, openaiAppend, anthropicAppend, anthropicMessageAppend, responsesAppend } = require('../../utils/inject-prompt');
const {
  scrubInjectedEcho,
  scrubOpenAiChatCompletion,
  scrubAnthropicResponse,
} = require('../../utils/inject-prompt-scrub');
const { canConsumePoints } = require('../../utils/points-deduct');
const {
  resolveSignatureConfig,
  preloadSignatureData,
  finalizeStreamSignature
} = require('../../utils/api-signature');
const proxyPool = require('../../proxy-pool');
const pluginHooks = require('../../plugins/hooks');
const { canRetryUpstreamError } = require('../../utils/upstream-retry-policy');
const wireShapes = require('../../protocol/wire-shapes');
const { forwardUpstreamHeaders } = require('../../utils/request-metrics');
const swallowImages = require('../../utils/swallow-images');
const { applySwallowImagesIfEnabled } = swallowImages;

const { relayNativeResponses } = require('./native-responses');
const { createNativeResponsesJsonProxy } = require('./responses-json-upstream');
const { openResponsesUpstreamStream } = require('./responses-stream-upstream');
const { persistResponsesUsage } = require('./responses-usage');
const { proxyAnthropicForResponses, proxyOpenAIForResponses, streamAnthropicAsResponses, streamOpenAIAsResponses } = require('./bridge-responses');
const { affinityKeyForRequest } = require('./cache-control');
const { convertResponsesInputToMessages, convertTextFormatToResponseFormat, convertToolsToChatCompletions } = require('./formats-responses');
const { handleFusionRequest } = require('./handler-fusion');
const { captureCallError } = require('./identity');
const { runWithEndpointFallback } = require('./key-fallback');
const providerExtensionRegistry = require('../../utils/provider-extension-registry');
const { refreshApiUserForRequest, resolveModelQueueForRequest, recordRequestModelBindingUse, markSessionFailureForQueue } = require('./model-queue');
const { resolveRequestModelQueue } = require('./model-resolution');
const { modelRouteParameters } = require('./route-parameters');
const { getModelConfig, getProviderForRequest } = require('./providers');
const { proxyViaBridge, streamBridgeAsClient } = require('./proxy-bridge');
const { createModelRateLimitCheck, checkPluginRateLimit } = require('./rate-limit');
const { buildUpstreamExceptionError, forwardUpstreamRetryAfter, isProxyErrorResult } = require('./upstream');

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
  const requestExtensions = await require('./plugin-pipeline').applyGatewayRequestExtensions(req, { model: req.body?.model || null, requestType: 'responses' });
  if (requestExtensions?.blocked) {
    for (const [header, value] of Object.entries(requestExtensions.headers || {})) { try { res.setHeader(header, value); } catch {} }
    return res.status(requestExtensions.status || 400).json(requestExtensions.body ?? {});
  }
  if (!Object.prototype.hasOwnProperty.call(req, '_requestedModel')) req._requestedModel = req.body?.model;
  const shortcutEntry = await require('./shortcut-entry').applyShortcutEntry(req, res, { protocol: 'responses', requestType: 'responses' });
  if (shortcutEntry.handled) return;

  // 吞图：剥离 input 中的图片并注入提示（默认禁用）；须在转换/透传前执行
  applySwallowImagesIfEnabled(req);

  // 隐私脱敏：把提示词里的密钥、密码、邮箱等替换为占位符，响应中自动还原；失败时拦截（fail-closed）
  if (!await require('../../utils/masking/request').applyMaskingOrRespond(req, res, 'openai')) return;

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
  const resolved = await resolveRequestModelQueue(req, req.apiUser, { requestType: 'responses' });
  req._routingMeta = resolved.routing || null;
  const modelQueue = resolved.queue;
  routeTrace.setRouteModelQueue(req, modelQueue, {
    requestedModel: req._requestedModel,
    requestType: 'responses',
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
  let currentProxyInfo = null;
  let chatBody = null;
  let routeParameters = null;
  let selectedQueueIndex = -1;
  const checkModelRateLimit = createModelRateLimitCheck(req, () => typeof input === 'string' ? input.length / 4 : 500);

  for (let i = 0; i < modelQueue.length; i++) {
    req._upstreamAttemptContext.modelIdentity = null;
    req._upstreamAttemptContext.quotaModel = null;
    const queueModelId = modelQueue[i];
    const hasMore = i < modelQueue.length - 1;
    const cfg = await getModelConfig(queueModelId, req.apiUser.userId);
    if (!cfg) {
      Logger.warn(`[Responses] 队列模型未找到 attempt=${i + 1}/${modelQueue.length}: ${queueModelId}`);
      lastError = { status: 404, body: { error: { message: `Model '${queueModelId}' not found`, type: 'not_found_error' } }, retryable: false };
      routeTrace.recordLocalAttempt(req, { stage: 'model', modelId: queueModelId, status: 'failed', httpStatus: 404, errorCode: 'model_not_found', errorMessage: lastError.body.error.message, retryable: false });
      if (hasMore && lastError.retryable) continue;
      return res.status(404).json(lastError.body);
    }

    req._upstreamAttemptContext.quotaModel = cfg;
    const upModel = cfg.upstream_model_id || cfg.id;
    const rateLimitReason = checkModelRateLimit(cfg, upModel);
    if (rateLimitReason) {
      routeTrace.recordLocalAttempt(req, { stage: 'model', modelId: cfg.id || queueModelId, upstreamModel: upModel, providerId: cfg.provider, status: 'rejected', httpStatus: 429, errorClass: 'rate_limited', errorCode: 'rate_limit_exceeded', errorMessage: rateLimitReason, retryable: false });
      return res.status(429).json({ error: { message: rateLimitReason, type: 'rate_limit_error' } });
    }
    const pluginRateLimited = await checkPluginRateLimit(req, cfg, upModel);
    if (pluginRateLimited) {
      if (pluginRateLimited.retryAfter !== null) res.setHeader('Retry-After', String(pluginRateLimited.retryAfter));
      routeTrace.recordLocalAttempt(req, { stage: 'model', modelId: cfg.id || queueModelId, upstreamModel: upModel, providerId: cfg.provider, status: 'rejected', httpStatus: pluginRateLimited.status, errorClass: 'rate_limited', errorCode: 'plugin_rate_limited', errorMessage: pluginRateLimited.reason, retryable: false });
      return res.status(pluginRateLimited.status).json({ error: { message: pluginRateLimited.reason, type: 'rate_limit_error' } });
    }

    const prov = await getProviderForRequest(cfg.provider);
    if (!prov) {
      lastError = { status: 500, body: { error: { message: 'Provider not configured', type: 'server_error' } }, retryable: true };
      routeTrace.recordLocalAttempt(req, { stage: 'model', modelId: cfg.id || queueModelId, upstreamModel: upModel, providerId: cfg.provider, status: 'failed', httpStatus: 500, errorCode: 'provider_not_configured', errorMessage: 'Provider not configured', retryable: true });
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
    if (upstreamModel === 'gpt-6-luna' && chatBody.tools?.length) chatBody.reasoning_effort = 'none';
    req.apiUser._inputPrice = modelConfig.input_price_per_1k_tokens || 0;
    req.apiUser._outputPrice = modelConfig.output_price_per_1k_tokens || 0;
    routeParameters = modelRouteParameters(req, modelConfig.id, 'responses');
    selectedQueueIndex = i;
    recordRequestModelBindingUse(req.apiUser, resolved);

    // 非流式：在此循环内直接尝试上游并支持回退
    if (!stream) {
      const liveCallStart = Date.now();
      const signal = req._requestLifecycle?.signal;
      const beforeSuccess = (provider, result) => persistResponsesUsage(req, { modelConfig, model, provider, input, result, liveCallStart });
      const runNativeResponses = createNativeResponsesJsonProxy({
        req, res, body, routeParameters, modelId: modelConfig.id || model, upstreamModel,
        forwardReasoning: modelConfig.forward_reasoning_effort, agent: currentProxyInfo?.agent, beforeSuccess,
      });

      try {
        const result = await runWithEndpointFallback(provider, req, res, hasMore, 'responses', async (pwk, keyOpts) => {
          if (pwk.format === 'responses') return runNativeResponses(pwk, keyOpts);
          const proxyOpts = {
            routeParameters,
            suppressErrorResponse: keyOpts.suppressErrorResponse,
            hasMoreEndpoints: keyOpts.hasMoreEndpoints,
            beforeSuccess: usage => beforeSuccess(pwk, usage),
          };
          if (pwk.format === 'gemini' || providerExtensionRegistry.isRegisteredFormat(pwk.format)) {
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
                ...proxyOpts,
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
          routeTrace.setRouteOutcome(req, { status: 'failed', httpStatus: result.status, selectedModel: queueModelId, providerId: provider?.id || null, errorCode: routeTrace.errorCodeFromBody(result.body), errorMessage: routeTrace.errorMessageFromBody(result.body) });
          const willRetry = hasMore && result.retryable && !res.headersSent;
          captureCallError(req, {
            modelId: modelConfig.id || model, providerId: provider?.id, requestType: 'responses',
            status: result.status, body: result.body, latencyMs: Date.now() - liveCallStart, isFinal: !willRetry
          });
          if (willRetry) {
            markSessionFailureForQueue(req, resolved, queueModelId);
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

        if (result === res) return;
        recordModelCall(modelConfig.id || model, true);
        recordLiveCallTest(modelConfig.id || model, {
          ok: true,
          latency_ms: Date.now() - liveCallStart,
          promptTokens: result.promptTokens,
          completionTokens: result.completionTokens
        });

        return;
      } catch (error) {
        if (signal?.aborted || req.aborted || res.destroyed) return;
        if (error.billingFailure) {
          Logger.error('[Responses] 用量记录错误:', error.cause || error);
          if (!res.headersSent) return res.status(500).json({ error: { message: error.message, type: 'server_error' } });
          res.destroy(error);
          return;
        }
        Logger.error(`[Responses] 代理错误 attempt=${i + 1}/${modelQueue.length}: model=${model}, error=${error.message}`);
        recordModelCall(modelConfig.id || model, false);
        recordLiveCallTest(modelConfig.id || model, { ok: false, latency_ms: Date.now() - liveCallStart, error: error.message });
        lastError = buildUpstreamExceptionError(error, 'openai');
        routeTrace.setRouteOutcome(req, { status: 'failed', httpStatus: lastError.status, selectedModel: queueModelId, providerId: provider?.id || null, errorCode: lastError.body?.error?.code || error?.code || null, errorMessage: lastError.body?.error?.message || error?.message || null });
        const willRetry = hasMore && !res.headersSent && canRetryUpstreamError(error, req._upstreamAttemptContext);
        captureCallError(req, {
          modelId: modelConfig.id || model, providerId: provider?.id, requestType: 'responses',
          status: lastError.status, error, latencyMs: Date.now() - liveCallStart, isFinal: !willRetry
        });
        if (res.headersSent) return;
        if (willRetry) {
          markSessionFailureForQueue(req, resolved, queueModelId);
          continue;
        }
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

  const liveCallStart = Date.now();
  try {
    const { response, selectedProvider, streamAttempt, streamErrText, invalidInput } = await openResponsesUpstreamStream({
      req, res, provider, upstreamModel, modelConfig, body, chatBody, routeParameters, agent: currentProxyInfo?.agent,
    });
    if (invalidInput) return res.status(400).json({ error: { message: 'input is required', type: 'invalid_request_error' } });
    if (!response.ok) {
      forwardUpstreamRetryAfter(res, response.status, response);
      Logger.error(`[Responses/${selectedProvider.format}] 上游错误: status=${response.status}`);
      recordModelCall(modelConfig.id || model, false);
      recordLiveCallTest(modelConfig.id || model, { ok: false, error: `HTTP ${response.status}` });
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
    if (pluginHooks.hasSubscribers('gateway:finalResponse') && typeof pluginHooks.applyFinalResponseHeaders === 'function') {
      await pluginHooks.applyFinalResponseHeaders(res, { provider: { id: selectedProvider.id, name: selectedProvider.name }, model: upstreamModel, requestType: 'responses' });
    }
    res.flushHeaders();
    const beforeSuccess = async usage => {
      const metrics = streamAttempt.finish({
        promptTokens: usage.promptTokens, completionTokens: usage.completionTokens, completed: true,
      });
      await persistResponsesUsage(req, {
        modelConfig, model, provider, input, result: { ...usage, metrics }, liveCallStart,
      });
    };
    let result;
    if (selectedProvider.format === 'responses') {
      result = await relayNativeResponses({
        req, res, provider: selectedProvider, modelConfig, model, upstreamModel, upstreamResp: response,
        attempt: streamAttempt, input, liveCallStart,
      });
    } else if (selectedProvider.format === 'gemini' || providerExtensionRegistry.isRegisteredFormat(selectedProvider.format)) {
      result = await streamBridgeAsClient({
        response,
        upstreamFormat: selectedProvider.format,
        clientDialect: 'responses',
        req,
        res,
        id: respId,
        model: upstreamModel,
        provider: selectedProvider,
        beforeSuccess,
      });
    } else {
      const convertStream = selectedProvider.format === 'anthropic' ? streamAnthropicAsResponses : streamOpenAIAsResponses;
      result = await convertStream(response.body.getReader(), new TextDecoder(), res, req, respId, upstreamModel, body, {
        provider: selectedProvider,
        providerName: selectedProvider.name,
        beforeSuccess,
      });
    }

    res.end();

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
  } catch (error) {
    if (req.aborted || req._requestLifecycle?.signal.aborted || res.destroyed || res.writableEnded || res.writableFinished) return;
    if (error.billingFailure) {
      Logger.error('[Responses] 用量记录错误:', error.cause || error);
      res.destroy(error);
      return;
    }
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
