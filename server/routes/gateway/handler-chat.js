'use strict';

// 网关实现：handleChatCompletion, handleFusionRequest, collectDiscoverableKeyModels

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
const pluginHooks = require('../../plugins/hooks');
const { processFusion } = require('../../fusion');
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

const { bridgeRequest, captureCallError, modelIdentityValues } = require('./identity');
const { runWithEndpointFallback } = require('./key-fallback');
const { adjustBillingCost, checkRateLimit, effectiveRateLimit } = require('./limits');
const { TEST_MODEL_TEXT, TEST_MODEL_THINKING, refreshApiUserForRequest, resolveModelQueueForRequest } = require('./model-queue');
const { buildUsagePluginMeta, getModelConfig, getProviderForRequest } = require('./providers');
const { proxyAnthropic } = require('./proxy-anthropic');
const { proxyViaBridge } = require('./proxy-bridge');
const { proxyChatToResponses, proxyOpenAI } = require('./proxy-openai');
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
  if (!Object.prototype.hasOwnProperty.call(req, '_requestedModel')) req._requestedModel = req.body?.model;

  // 吞图：在转发前剥离客户端图片并注入提示（默认禁用）
  applySwallowImagesIfEnabled(req);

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
    `[Chat] 收到请求: queue=[${modelQueue.join(',')}], stream=${!!stream}, messages=${messages?.length}` +
    `, source=${resolved.requestSource}` +
    (resolved.harnessOverride ? ', harness_override=1' : ', harness_override=0')
  );

  if (!messages || !Array.isArray(messages)) {
    return res.status(400).json({ error: { message: 'Missing required parameters: messages', type: 'invalid_request_error' } });
  }

  let lastError = null;

  for (let i = 0; i < modelQueue.length; i++) {
    req._upstreamAttemptContext.modelIdentity = null;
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
      if (hasMore && lastError.retryable) continue;
      return res.status(404).json(lastError.body);
    }

    // 将 model 解析为上游模型 id（别名→原始id）
    const userRequestedModel = queueModelId;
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

    // 速率限制检查（模型级别 + 用户级别，取较严格的值）
    const modelRpm = modelConfig.rate_limit_rpm || 0;
    const modelTpm = modelConfig.rate_limit_tpm || 0;
    const policyRateLimits = req.policyRateLimits || {};
    const userRpm = effectiveRateLimit(req.apiUser.userRateLimitRpm, policyRateLimits.rpm);
    const userTpm = effectiveRateLimit(req.apiUser.userRateLimitTpm, policyRateLimits.tpm);

    const effectiveRpm = (modelRpm > 0 && userRpm > 0) ? Math.min(modelRpm, userRpm) : (modelRpm || userRpm);
    const effectiveTpm = (modelTpm > 0 && userTpm > 0) ? Math.min(modelTpm, userTpm) : (modelTpm || userTpm);

    if (effectiveRpm > 0 || effectiveTpm > 0) {
      const estimatedTokens = (messages.reduce((sum, m) => sum + (m.content?.length || 0), 0) / 4) || 500;
      const rpmKey = `rpm:${req.apiUser.userId}:${model}`;
      const rpmCheck = checkRateLimit(rpmKey, effectiveRpm, 0, 0);
      if (rpmCheck.limited) {
        Logger.warn(`[Chat] 速率限制 attempt=${i + 1}/${modelQueue.length}: ${rpmCheck.reason}, user=${req.apiUser.username}, model=${model}`);
        lastError = { status: 429, body: { error: { message: rpmCheck.reason, type: 'rate_limit_error' } }, retryable: false };
        if (hasMore && lastError.retryable) continue;
        return res.status(429).json(lastError.body);
      }
      const tpmKey = `tpm:${req.apiUser.userId}:${model}`;
      const tpmCheck = checkRateLimit(tpmKey, 0, effectiveTpm, Math.ceil(estimatedTokens));
      if (tpmCheck.limited) {
        Logger.warn(`[Chat] 速率限制 attempt=${i + 1}/${modelQueue.length}: ${tpmCheck.reason}, user=${req.apiUser.username}, model=${model}`);
        lastError = { status: 429, body: { error: { message: tpmCheck.reason, type: 'rate_limit_error' } }, retryable: false };
        if (hasMore && lastError.retryable) continue;
        return res.status(429).json(lastError.body);
      }
    }

    const provider = await getProviderForRequest(modelConfig.provider);
    if (!provider) {
      Logger.warn(`[Chat] 供应商未配置 attempt=${i + 1}/${modelQueue.length}: ${modelConfig.provider}`);
      lastError = { status: 500, body: { error: { message: 'Provider not configured', type: 'server_error' } }, retryable: true };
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
      result = await runWithEndpointFallback(provider, req, res, suppressErrorResponse, 'chat', async (pwk, keyOpts) => {
        providerWithKey = pwk;
        const proxyOpts = { suppressErrorResponse: keyOpts.suppressErrorResponse };
        if (pwk.format === 'gemini') {
          return proxyViaBridge({
            provider: pwk,
            model,
            body,
            sourceDialect: 'openai',
            clientDialect: 'openai',
            stream: !!stream,
            res,
            req,
            options: { suppressErrorResponse: keyOpts.suppressErrorResponse, requestType: 'chat', scrubPrompt: req.apiUser?.injectPrompt || '' }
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
      const willRetry = hasMore && !res.headersSent && canRetryUpstreamError(error, req._upstreamAttemptContext);
      captureCallError(req, {
        modelId: uptimeModelId, providerId: provider?.id, requestType: 'chat',
        status: lastError.status, error, latencyMs: Date.now() - liveCallStart, isFinal: !willRetry
      });
      if (res.headersSent) return;
      if (willRetry) {
        Logger.warn(`[Chat] 队列回退 attempt=${i + 1}/${modelQueue.length} model=${queueModelId} reason=exception`);
        continue;
      }
      return res.status(lastError.status).json(lastError.body);
    }

    if (isProxyErrorResult(result)) {
      recordModelCall(uptimeModelId, false);
      recordLiveCallTest(uptimeModelId, { ok: false, latency_ms: Date.now() - liveCallStart, error: `HTTP ${result.status}` });
      lastError = { status: result.status, body: result.body, retryable: result.retryable };
      const willRetry = hasMore && result.retryable && !res.headersSent;
      captureCallError(req, {
        modelId: uptimeModelId, providerId: provider?.id, requestType: 'chat',
        status: result.status, body: result.body, latencyMs: Date.now() - liveCallStart, isFinal: !willRetry
      });
      if (res.headersSent) return;
      if (hasMore && result.retryable) {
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
    let pointsCost = 0;
    if (totalTokens > 0) {
      const calculated = calculateCost(modelConfig, result, req.body);
      weightedTokens = calculated.weightedTokens;
      pointsCost = calculated.pointsCost;
    }

    if (pointsCost > 0 || totalTokens > 0) {
      try {
        // billing:calculate 钩子可调整单次扣费（倍率/固定额/重写）
        const pointsToDeduct = await adjustBillingCost(weightedTokens, pointsCost, {
          userId: req.apiUser.userId,
          teamId: req.apiUser.teamId,
          model: modelConfig.id || userRequestedModel,
          provider: provider?.id || null,
          requestType: 'chat',
        });
        // 前置配额决策：usage_records.cost 写实扣值（任一配额有余量 → 0；全部耗尽 → 加权 token 费用）
        const realDeduct = await calculatePointsToDeduct({ userId: req.apiUser.userId, teamId: req.apiUser.teamId, weightedTokens, pointsCost: pointsToDeduct });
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
        const usageResult = await recordUsageAndDeduct({ pool, usageQuery: `INSERT INTO usage_records (user_id, model_id, api_key_id, tokens_used, prompt_tokens, completion_tokens,
           cached_tokens, weighted_tokens, provider_id, request_type, messages, response, cost, latency_ms, ip_address, request_source, user_agent, plugin_meta, requested_model, resolved_model, response_model, ${USAGE_METRIC_COLUMNS})
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, ${usageMetricPlaceholders(22)}) RETURNING id`, usageValues: [req.apiUser.userId, localModelId, req.apiUser.keyId, totalTokens,
           result.promptTokens || 0, result.completionTokens || 0,
           result.cachedTokens || 0, weightedTokens,
           provider?.id || null, 'chat', JSON.stringify(redactMediaForStorage(messages)), result.content || null, realDeduct,
           latencyMs, clientIp(req), clientMetaFromReq(req).requestSource, clientMetaFromReq(req).userAgent,
           pluginMeta, ...modelIdentityValues(req), ...usageMetricValues(result.metrics)], userId: req.apiUser.userId, teamId: req.apiUser.teamId, weightedTokens, pointsCost: pointsToDeduct, pointsToDeduct: realDeduct });
        if (!usageResult.ok) throw new Error(usageResult.error || '用量记录与扣款失败');
        req._usageRecordId = usageResult.id || null;
        recordQuotaData(req.apiUser.userId, localModelId, totalTokens, weightedTokens, realDeduct);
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

// Fusion 模型请求处理
async function handleFusionRequest(req, res, format = 'openai') {
  const { messages, temperature, max_tokens, stream, fusion_preset, tools, tool_choice, response_format } = req.body;

  Logger.info(`[Fusion] 收到请求: stream=${!!stream}, messages=${messages?.length}, user=${req.apiUser.username}, format=${format}`);

  const sendFusionError = (status, type, message) => {
    if (format === 'anthropic') {
      return res.status(status).json({ type: 'error', error: { type: type === 'server_error' ? 'api_error' : type, message } });
    }
    return res.status(status).json({ error: { message, type } });
  };

  if (!messages || !Array.isArray(messages)) {
    return sendFusionError(400, 'invalid_request_error', 'Missing required parameters: messages');
  }

  try {
    const startTime = Date.now();
    const result = await processFusion(
      { messages, temperature, max_tokens, fusion_preset, tools, tool_choice, response_format },
      req,
      {
        stream: !!stream,
        res: stream ? res : null,
        format,
        tools,
        tool_choice,
        response_format,
        requestContext: req._upstreamAttemptContext,
        signal: req._requestLifecycle?.signal,
        requestUserId: req.apiUser.userId,
        apiKeyFusionConfig: {
          panel_models: req.apiUser.fusionPanelModels || [],
          judge_model_id: req.apiUser.fusionJudgeModelId || '',
          outer_model_id: req.apiUser.fusionOuterModelId || '',
          synthesis_prompt_enabled: req.apiUser.fusionSynthesisPromptEnabled !== false
        }
      }
    );

    // 注入提示词回显净化：Fusion 合成输出在组装响应/入库前统一剥离（仅启用注入的请求）
    if (!stream && req.apiUser?.injectPrompt && typeof result.content === 'string') {
      result.content = scrubInjectedEcho(result.content, { exactText: req.apiUser.injectPrompt });
    }

    // 非流式模式：返回完整响应
    if (!stream) {
      if (format === 'anthropic') {
        const response = {
          id: 'msg_fusion_' + Date.now(),
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: result.content || '' }],
          model: 'fusion',
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: {
            input_tokens: result.usage?.promptTokens || 0,
            output_tokens: result.usage?.completionTokens || 0
          },
          fusion: result.fusion
        };
        // 对外 usage 用外层合成模型的 token；全链路汇总仅用于内部计费
        try {
          await finalizeJsonSignature(req, res, 'anthropic', response, {
            model: 'fusion',
            normalized: {
              promptTokens: result.usage?.promptTokens || 0,
              completionTokens: result.usage?.completionTokens || 0,
              cachedTokens: result.usage?.cachedTokens || 0
            }
          });
        } catch (e) {
          Logger.warn(`[Fusion] 签名生成失败: ${e.message}`);
        }
        res.json(response);
      } else {
        const response = {
          id: 'chatcmpl-fusion-' + Date.now(),
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'fusion',
          choices: [{
            index: 0,
            message: {
              role: 'assistant',
              content: result.content
            },
            finish_reason: 'stop'
          }],
          usage: {
            prompt_tokens: result.usage?.promptTokens || 0,
            completion_tokens: result.usage?.completionTokens || 0,
            total_tokens: (result.usage?.promptTokens || 0) + (result.usage?.completionTokens || 0)
          },
          fusion: result.fusion
        };
        try {
          await finalizeJsonSignature(req, res, 'openai', response, {
            model: 'fusion',
            normalized: {
              promptTokens: result.usage?.promptTokens || 0,
              completionTokens: result.usage?.completionTokens || 0,
              cachedTokens: result.usage?.cachedTokens || 0
            }
          });
        } catch (e) {
          Logger.warn(`[Fusion] 签名生成失败: ${e.message}`);
        }
        res.json(response);
      }
    }

    // 汇总各阶段 prompt / completion token（勿把 total 塞进 prompt_tokens）
    let fusionPromptTokens = 0;
    let fusionCompletionTokens = 0;
    const accumulateUsage = (usage) => {
      if (!usage) return;
      fusionPromptTokens += usage.promptTokens || 0;
      fusionCompletionTokens += usage.completionTokens || 0;
    };
    if (result.panelResults) {
      for (const panel of result.panelResults) {
        if (panel.success) accumulateUsage(panel.usage);
      }
    }
    accumulateUsage(result.judgeResult?.usage);
    accumulateUsage(result.usage);
    const totalTokens = result.totalTokens
      || (fusionPromptTokens + fusionCompletionTokens);

    // 计算 Fusion 总成本（加权 token 口径）
    let totalWeightedTokens = 0;
    if (result.panelResults) {
      for (const panel of result.panelResults) {
        if (panel.success && panel.usage) {
          const modelConfig = await getModelConfig(panel.model_id);
          if (modelConfig) {
            const { calculateCost } = require('../../utils/billing');
            const panelCalc = calculateCost(modelConfig, panel.usage);
            totalWeightedTokens += panelCalc.weightedTokens;
          }
        }
      }
    }

    // Judge 模型成本
    if (result.judgeResult?.usage && result.judgeResult?.model_id) {
      const judgeModelConfig = await getModelConfig(result.judgeResult.model_id);
      if (judgeModelConfig) {
        const { calculateCost } = require('../../utils/billing');
        const judgeCalc = calculateCost(judgeModelConfig, result.judgeResult.usage);
        totalWeightedTokens += judgeCalc.weightedTokens;
      }
    }

    // 外层模型成本
    if (result.usage && (result.usage.promptTokens || result.usage.completionTokens) && result.model_id) {
      const outerModelConfig = await getModelConfig(result.model_id);
      if (outerModelConfig) {
        const { calculateCost } = require('../../utils/billing');
        const outerCalc = calculateCost(outerModelConfig, result.usage);
        totalWeightedTokens += outerCalc.weightedTokens;
      }
    }

    const fusionPointsCost = totalWeightedTokens / 1000000;

    if (fusionPointsCost > 0 || totalTokens > 0) {
      try {
        const pointsToDeduct = await adjustBillingCost(totalWeightedTokens, fusionPointsCost, {
          userId: req.apiUser.userId,
          teamId: req.apiUser.teamId,
          model: 'fusion',
          provider: null,
          requestType: 'fusion',
        });
        // 前置配额决策：usage_records.cost 写实扣值（任一配额有余量 → 0；全部耗尽 → 加权 token 费用）
        const realDeduct = await calculatePointsToDeduct({ userId: req.apiUser.userId, teamId: req.apiUser.teamId, weightedTokens: totalWeightedTokens, pointsCost: pointsToDeduct });
        const pluginMeta = await buildUsagePluginMeta({
          userId: req.apiUser.userId,
          model: 'fusion',
          provider: null,
          requestType: 'fusion',
          apiKeyId: req.apiUser.keyId,
        }, req.body.messages ?? req.body.input, req.body.system ?? req.body.instructions, req);

        const fusionMetrics = getRequestMetrics(req).fallbackSnapshot({
          stream: !!stream, promptTokens: fusionPromptTokens, completionTokens: fusionCompletionTokens
        });
        const usageResult = await recordUsageAndDeduct({ pool, usageQuery: `INSERT INTO usage_records (user_id, api_key_id, tokens_used, prompt_tokens, completion_tokens,
           weighted_tokens, provider_id, request_type, messages, response, cost, latency_ms, ip_address, request_source, user_agent, plugin_meta, requested_model, resolved_model, response_model, ${USAGE_METRIC_COLUMNS})
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, ${usageMetricPlaceholders(20)}) RETURNING id`, usageValues: [req.apiUser.userId, req.apiUser.keyId, totalTokens,
           fusionPromptTokens, fusionCompletionTokens,
           totalWeightedTokens, null, 'fusion',
           JSON.stringify(redactMediaForStorage(messages)), result.content || null, realDeduct,
           Date.now() - startTime, clientIp(req), clientMetaFromReq(req).requestSource, clientMetaFromReq(req).userAgent,
           pluginMeta, ...modelIdentityValues(req, true), ...usageMetricValues(fusionMetrics)], userId: req.apiUser.userId, teamId: req.apiUser.teamId, weightedTokens: totalWeightedTokens, pointsCost: pointsToDeduct, pointsToDeduct: realDeduct });
        if (!usageResult.ok) throw new Error(usageResult.error || '用量记录与扣款失败');
        req._usageRecordId = usageResult.id || null;

        // 记录 Fusion 专用用量
        await pool.query(
          `INSERT INTO fusion_usage_records (user_id, api_key_id, config_id, panel_results, judge_result,
           final_content, total_tokens, total_cost, latency_ms)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [req.apiUser.userId, req.apiUser.keyId, null,
           JSON.stringify(result.panelResults || []),
           JSON.stringify(result.judgeResult || {}),
           result.content || null, totalTokens, pointsToDeduct, result.fusion?.total_latency || 0]
        );
        recordQuotaData(req.apiUser.userId, 'fusion', totalTokens, totalWeightedTokens, realDeduct);
      } catch (err) {
        Logger.error('[Fusion] 用量记录错误:', err);
        if (err.billingFailure) {
          if (!res.headersSent) return sendFusionError(500, 'server_error', 'Billing failed; request was not charged.');
          res.destroy(err);
          return;
        }
      }
    }

    Logger.info(`[Fusion] 完成: latency=${Date.now() - startTime}ms, tokens=${totalTokens}, weightedTokens=${totalWeightedTokens}`);
  } catch (error) {
    const denied = error?.code === 'model_access_denied';
    const status = denied ? 403 : 500;
    Logger.error(`[Fusion] 处理失败: ${error.message}, code=${error.code || 'unknown'}, stack=${error.stack}`);
    captureCallError(req, {
      modelId: 'fusion', requestType: 'fusion',
      status, error, isFinal: true
    });
    if (!res.headersSent) {
      if (format === 'anthropic') {
        res.status(status).json({ type: 'error', error: { type: denied ? 'permission_error' : 'api_error', message: error.message, ...(denied ? { code: 'model_access_denied' } : {}) } });
      } else {
        res.status(status).json({ error: { message: denied ? error.message : 'Fusion processing failed: ' + error.message, type: denied ? 'permission_error' : 'server_error', ...(denied ? { code: 'model_access_denied' } : {}) } });
      }
    }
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
  handleFusionRequest,
  collectDiscoverableKeyModels,
};
