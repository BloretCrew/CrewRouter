'use strict';

// 网关实现：proxyAnthropicToAnthropic, proxyOpenAIToAnthropic, proxyOpenAIStreamToAnthropic, proxyOpenAINonStreamToAnthropic

const Logger = require('../../logger');
const { createSSEDataReader } = require('../../protocol/sse');
const { normalizeUsageTokens, mergeOpenAIUsageFrame } = require('../../utils/token-normalize');
const {
  scrubInjectedEcho,
  scrubOpenAiChatCompletion,
  scrubAnthropicResponse,
  scrubResponsesApiResult,
} = require('../../utils/inject-prompt-scrub');
const {
  resolveSignatureConfig,
  preloadSignatureData,
  finalizeJsonSignature,
  finalizeStreamSignature
} = require('../../utils/api-signature');
const proxyPool = require('../../proxy-pool');
const pluginHooks = require('../../plugins/hooks');
const { watchClientStreamReader } = require('../../utils/stream-reader-cleanup');
const protocolBridge = require('../../protocol/bridge');
const wireShapes = require('../../protocol/wire-shapes');
const { formatSSE } = require('../../protocol/sse');
const { relaySignatureStream } = require('../../utils/signature-stream-relay');
const {
  USAGE_METRIC_COLUMNS,
  getRequestMetrics,
  markActiveFirstByte,
  markActiveToken,
  textByteLength,
  usageMetricPlaceholders,
  usageMetricValues,
  forwardUpstreamHeaders,
} = require('../../utils/request-metrics');
const { cleanBaseUrl, upstreamUrl } = require('../../utils/url-validator');

const { applyRouteParameters, routeServiceTier } = require('./route-parameters');
const { buildUpstreamHeaders } = require('./auth');
const { addFourthCacheBreakpoint, affinityKeyForRequest, cloneMessagesForCacheAnnotation } = require('./cache-control');
const { convertAnthropicToOpenAI, convertOpenAIToAnthropicResponse } = require('./formats-messages');
const { bridgeRequest } = require('./identity');
const { discardEndpointErrorForFallback } = require('./key-fallback');
const { UPSTREAM_STREAM_TIMEOUT, UPSTREAM_TIMEOUT, fetchWithProxyRetry, forwardUpstreamRetryAfter, readUpstreamErrorBody, respondProxyError } = require('./upstream');

// Anthropic -> Anthropic 直接代理
async function proxyAnthropicToAnthropic(provider, model, body, stream, res, req, options = {}) {
  const suppressErrorResponse = !!options.suppressErrorResponse;
  const baseUrl = cleanBaseUrl(provider.base_url);
  const url = upstreamUrl(baseUrl, '/messages');
  const headers = buildUpstreamHeaders(provider, req, {
    'Content-Type': 'application/json',
    'anthropic-version': req.headers['anthropic-version'] || '2023-06-01'
  });
  if (provider.api_key) {
    headers['x-api-key'] = provider.api_key;
  }
  // anthropic-beta 等协议级头由 buildUpstreamHeaders 统一透传


  // 前向兼容：整包透传上游 Anthropic 字段（含 safeguards、context_management 等新能力），
  // 只覆盖网关自有的 model/stream。协议桥在同方言往返中保留未知顶层字段。
  let upstreamBody = { ...body, model, max_tokens: body.max_tokens, messages: cloneMessagesForCacheAnnotation(body.messages), stream: !!stream };
  delete upstreamBody.response_format;
  addFourthCacheBreakpoint(upstreamBody, body.system);
  Object.assign(upstreamBody, bridgeRequest('anthropic', upstreamBody, { quirks: protocolBridge.getDialectCapability('anthropic').quirks }));
  upstreamBody = applyRouteParameters(upstreamBody, headers, options.routeParameters, 'anthropic', model);

  // 代理池支持
  const proxyRoute = await proxyPool.getProxyRoute(provider, affinityKeyForRequest(req, req.body));
  let currentProxyInfo = proxyRoute.proxyInfo;

  const msgCount = body.messages?.length || 0;
  Logger.info(`[proxyAnthropicToAnthropic] 请求: provider=${provider.id}(${provider.name}), url=${url}, model=${model}, stream=${!!stream}, messages=${msgCount}, max_tokens=${body.max_tokens ?? '-'}, temperature=${body.temperature ?? '-'}, proxy=${currentProxyInfo?.proxyUrl || 'none'}`);
  const startTime = Date.now();
  const attempt = getRequestMetrics(req).beginAttempt({
    stream: !!stream, model, providerId: provider.id, format: 'anthropic',
    serviceTier: options.routeParameters?.settings.fast ? routeServiceTier(upstreamBody, 'anthropic') : body.service_tier || (body.speed === 'fast' ? 'fast' : null)
  });

  if (stream) {
    const { response, currentProxyInfo: finalProxyInfo } = await fetchWithProxyRetry(
      { url, headers, body: upstreamBody, timeoutMs: UPSTREAM_STREAM_TIMEOUT },
      provider,
      proxyRoute,
      'proxyAnthropicToAnthropic',
      { requestContext: req._upstreamAttemptContext, model, requestType: 'proxyAnthropicToAnthropic', affinityKey: affinityKeyForRequest(req, req.body) }
    );
    currentProxyInfo = finalProxyInfo;

    if (!response.ok) {
      const fallback = options.hasMoreEndpoints && await discardEndpointErrorForFallback(response, req, res, true, 'anthropic');
      if (fallback) return fallback;
      forwardUpstreamRetryAfter(res, response.status, response);
      const errText = await response.text();
      const latency = Date.now() - startTime;
      Logger.error(`[proxyAnthropicToAnthropic] 上游错误: provider=${provider.id}(${provider.name}), status=${response.status}, latency=${latency}ms, body=${errText.substring(0, 500)}`);
      // 标准化错误映射
      let errBody;
      try { errBody = JSON.parse(errText); } catch { errBody = errText; }
      const { toAnthropicError } = require('../../utils/error-mapper');
      return respondProxyError(res, response.status, toAnthropicError(errBody, response.status), { suppressErrorResponse });
    }

    forwardUpstreamHeaders(res, response.headers);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-store');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (pluginHooks.hasSubscribers('gateway:finalResponse') && typeof pluginHooks.applyFinalResponseHeaders === 'function') {
      await pluginHooks.applyFinalResponseHeaders(res, { provider: { id: provider.id, name: provider.name }, model, requestType: 'proxyAnthropicToAnthropic' });
    }
    res.flushHeaders();

    Logger.stream(`[proxyAnthropicToAnthropic] SSE 头已发送, 开始流式传输: provider=${provider.id}(${provider.name}), model=${model}, url=${url}`);

    let relay;
    try {
      relay = await relaySignatureStream({
        response, req, res, format: 'anthropic', model, provider,
        rewriteEvent: async data => {
          if (!pluginHooks.hasSubscribers('gateway:responseChunk')) return data;
          const rewritten = await pluginHooks.maybeRewriteChunk(JSON.stringify(data), {
            model, requestType: 'proxyAnthropicToAnthropic', affinityKey: affinityKeyForRequest(req, req.body)
          });
          return rewritten ? JSON.parse(rewritten) : null;
        },
        onEvent: event => {
          if (event.type === 'message_start') attempt.markFirstByte();
          if (event.type === 'content_block_delta') {
            attempt.markToken(event.delta?.type === 'thinking_delta' ? 'reasoning' : 'content',
              textByteLength(event.delta?.text || ''));
          }
        }
      });
      await relay.finish();
    } catch (error) {
      if (!req.aborted && !req._requestLifecycle?.signal.aborted && !res.destroyed && !res.writableEnded) {
        res.write(formatSSE({ event: 'error', data: {
          type: 'error', error: { type: 'api_error', message: 'Upstream stream interrupted', code: 'upstream_stream_interrupted' }
        } }));
        res.end();
      }
      throw error;
    }
    const normalized = normalizeUsageTokens(relay.usage, 'anthropic');
    const { promptTokens, completionTokens, cachedTokens } = normalized;
    const totalContent = relay.content;
    const latency = Date.now() - startTime;
    res.end();
    if (currentProxyInfo?.proxyId) {
      proxyPool.markProxySuccess(provider.id, currentProxyInfo.proxyId, Date.now() - startTime);
    }
    const cacheHitRate = promptTokens > 0 ? (cachedTokens / promptTokens * 100).toFixed(1) : 0;
    Logger.info(`[proxyAnthropicToAnthropic] 流式完成: provider=${provider.id}(${provider.name}), model=${model}, latency=${latency}ms, prompt_tokens=${promptTokens}, completion_tokens=${completionTokens}, cached_tokens=${cachedTokens}, cache_hit_rate=${cacheHitRate}%`);
    const metricsSnapshot = attempt.finish({ promptTokens, completionTokens, cacheCreationTokens: normalized.cacheCreationTokens ?? null, reasoningTokens: normalized.reasoningTokens ?? null, completed: true });
    return { ...normalized, content: totalContent, metrics: metricsSnapshot };
  } else {
    const { response, currentProxyInfo: finalProxyInfo } = await fetchWithProxyRetry(
      { url, headers, body: upstreamBody, timeoutMs: UPSTREAM_TIMEOUT },
      provider,
      proxyRoute,
      'proxyAnthropicToAnthropic',
      { requestContext: req._upstreamAttemptContext, model, requestType: 'proxyAnthropicToAnthropic', affinityKey: affinityKeyForRequest(req, req.body) }
    );
    currentProxyInfo = finalProxyInfo;

    const latency = Date.now() - startTime;

    if (!response.ok) {
      const fallback = options.hasMoreEndpoints && await discardEndpointErrorForFallback(response, req, res, true, 'anthropic');
      if (fallback) return fallback;
      forwardUpstreamRetryAfter(res, response.status, response);
      const data = await readUpstreamErrorBody(response);
      Logger.error(`[proxyAnthropicToAnthropic] 上游错误: provider=${provider.id}(${provider.name}), status=${response.status}, latency=${latency}ms, body=${JSON.stringify(data).substring(0, 500)}`);
      const { toAnthropicError } = require('../../utils/error-mapper');
      return respondProxyError(res, response.status, toAnthropicError(data, response.status), { suppressErrorResponse });
    }

    const data = await response.json();
    // 插件 gateway:upstreamResponse 钩子：改写上游返回的响应体
    let hookData = data;
    if (pluginHooks.hasSubscribers('gateway:upstreamResponse') && typeof pluginHooks.applyUpstreamResponse === 'function') {
      const rewritten = await pluginHooks.applyUpstreamResponse({ status: response.status, body: data }, {
        provider: { id: provider.id, name: provider.name },
        model,
        requestType: 'proxyAnthropicToAnthropic',
      });
      if (rewritten !== undefined && rewritten !== null) hookData = rewritten;
    }

    if (currentProxyInfo?.proxyId) {
      proxyPool.markProxySuccess(provider.id, currentProxyInfo.proxyId, latency);
    }

    const normalized = normalizeUsageTokens(hookData.usage, 'anthropic');

    // 插件 gateway:finalResponse 钩子：追加自定义响应头，并按需替换最终响应体
    let finalHookData = hookData;
    if (pluginHooks.hasSubscribers('gateway:finalResponse') && typeof pluginHooks.applyFinalResponseHeaders === 'function') {
      const replaced = await pluginHooks.applyFinalResponseHeaders(res, { provider: { id: provider.id, name: provider.name }, model, requestType: 'proxyAnthropicToAnthropic' }, hookData);
      if (replaced && typeof replaced === 'object') finalHookData = replaced;
    }
    // 注入提示词回显净化：模型复述 system 注入块时，返回前剥离（仅启用注入的请求）
    if (req.apiUser?.injectPrompt) {
      scrubAnthropicResponse(finalHookData, req.apiUser.injectPrompt);
    }
    const recordedContent = finalHookData.content?.map(b => b.text || '').join('') || '';
    if (finalHookData.service_tier) attempt.setServiceTier(finalHookData.service_tier);
    forwardUpstreamHeaders(res, response.headers);
    try {
      await finalizeJsonSignature(req, res, 'anthropic', finalHookData, {
        model, normalized, providerName: provider.name, provider
      });
    } catch (e) {
      Logger.warn(`[proxyAnthropicToAnthropic] 非流式签名生成失败: ${e.message}`);
    }
    res.json(finalHookData);
    const cacheHitRate = normalized.promptTokens > 0 ? (normalized.cachedTokens / normalized.promptTokens * 100).toFixed(1) : 0;
    Logger.info(`[proxyAnthropicToAnthropic] 非流式完成: provider=${provider.id}(${provider.name}), model=${model}, latency=${latency}ms, prompt_tokens=${normalized.promptTokens || 0}, completion_tokens=${normalized.completionTokens || 0}, cached_tokens=${normalized.cachedTokens || 0}, cache_hit_rate=${cacheHitRate}%`);
    const metricsSnapshot = attempt.finish({
      promptTokens: normalized.promptTokens,
      completionTokens: normalized.completionTokens,
      cacheCreationTokens: normalized.cacheCreationTokens ?? null,
      reasoningTokens: normalized.reasoningTokens ?? null,
      completed: true
    });
    return { ...normalized, content: recordedContent, metrics: metricsSnapshot };
  }
}

// OpenAI -> Anthropic 转换代理
async function proxyOpenAIToAnthropic(provider, model, body, stream, res, req, options = {}) {
  const openaiBody = applyRouteParameters(convertAnthropicToOpenAI({ ...body, model }), {}, options.routeParameters, 'openai', model);
  const msgCount = body.messages?.length || 0;
  Logger.info(`[proxyOpenAIToAnthropic] 转换请求: provider=${provider.id}(${provider.name}), model=${model}, stream=${!!stream}, messages=${msgCount}, max_tokens=${body.max_tokens ?? '-'}, temperature=${body.temperature ?? '-'}`);

  let openaiResult;
  if (stream) {
    openaiResult = await proxyOpenAIStreamToAnthropic(provider, model, openaiBody, res, req, options);
  } else {
    openaiResult = await proxyOpenAINonStreamToAnthropic(provider, model, openaiBody, res, req, options);
  }
  return openaiResult;
}

// OpenAI 流式响应 -> Anthropic 格式
async function proxyOpenAIStreamToAnthropic(provider, model, openaiBody, res, req, options = {}) {
  const suppressErrorResponse = !!options.suppressErrorResponse;
  const baseUrl = cleanBaseUrl(provider.base_url);
  const url = upstreamUrl(baseUrl, '/chat/completions');
  const headers = buildUpstreamHeaders(provider, req, {
    'Content-Type': 'application/json'
  });
  if (provider.api_key) {
    headers['Authorization'] = `Bearer ${provider.api_key}`;
  }
  const startTime = Date.now();
  const attempt = getRequestMetrics(req).beginAttempt({
    stream: true, model, providerId: provider.id, format: 'openai', serviceTier: openaiBody.service_tier
  });

  // 代理池支持
  const proxyRoute = await proxyPool.getProxyRoute(provider, affinityKeyForRequest(req, req.body));
  let currentProxyInfo = proxyRoute.proxyInfo;


  const { response, currentProxyInfo: finalProxyInfo } = await fetchWithProxyRetry(
    { url, headers, body: { ...openaiBody, stream: true, stream_options: { include_usage: true } }, timeoutMs: UPSTREAM_STREAM_TIMEOUT },
    provider,
    proxyRoute,
    'proxyOpenAIToAnthropic',
    { requestContext: req._upstreamAttemptContext, model, requestType: 'proxyOpenAIToAnthropic', affinityKey: affinityKeyForRequest(req, req.body) }
  );
  currentProxyInfo = finalProxyInfo;

  if (!response.ok) {
    const fallback = options.hasMoreEndpoints && await discardEndpointErrorForFallback(response, req, res, true, 'anthropic');
    if (fallback) return fallback;
    forwardUpstreamRetryAfter(res, response.status, response);
    const err = await response.text();
    const latency = Date.now() - startTime;
    Logger.error(`[proxyOpenAIToAnthropic] 上游错误: provider=${provider.id}(${provider.name}), status=${response.status}, latency=${latency}ms, body=${err.substring(0, 500)}`);
    let errBody;
    try { errBody = JSON.parse(err); } catch { errBody = err; }
    const { toAnthropicError } = require('../../utils/error-mapper');
    return respondProxyError(res, response.status, toAnthropicError(errBody, response.status), { suppressErrorResponse });
  }

  forwardUpstreamHeaders(res, response.headers);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-store');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (pluginHooks.hasSubscribers('gateway:finalResponse') && typeof pluginHooks.applyFinalResponseHeaders === 'function') {
    await pluginHooks.applyFinalResponseHeaders(res, { provider: { id: provider.id, name: provider.name }, model, requestType: 'proxyOpenAIToAnthropic' });
  }
  res.flushHeaders();

  Logger.stream(`[proxyOpenAIToAnthropic] SSE 头已发送, 开始流式传输: provider=${provider.id}(${provider.name}), model=${model}, url=${url}`);

  const reader = response.body.getReader();
  const upstream = watchClientStreamReader(reader, res, req._requestLifecycle?.signal, count => {
    Logger.warn(`[proxyOpenAIToAnthropic] 背压等待drain: provider=${provider.id}, model=${model}, 累计=${count}次`);
  });

  const responseId = `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const anthropicModel = openaiBody.model || model;

  const messageStart = {
    type: 'message_start',
    message: {
      id: responseId,
      type: 'message',
      role: 'assistant',
      content: [],
      model: anthropicModel,
      stop_reason: null,
      stop_sequence: null,
      usage: wireShapes.anthropicUsage(null)
    }
  };
  const readData = createSSEDataReader();
  let totalContent = '';
  let lastUsage = null;
  let textBlockStarted = false;
  let textBlockIndex = null;
  let gotDone = false;
  let rawFinish = null;
  let chunkCount = 0;
  let sseLineCount = 0;
  let jsonParseErrors = 0;
  let firstChunkTime = null;

  // 工具名拆成多块时先攒齐再发 content_block_start，避免客户端拿到空 name。
  let nextBlockIndex = 0;
  const toolAssembler = wireShapes.createAnthropicToolAssembler(() => nextBlockIndex++);
  let thinkingBlockIndex = null;

  let lastDownstreamWrite = Date.now();
  const emitSSE = async (obj) => {
    // 插件 gateway:responseChunk 钩子：改写输出事件文本（仅文本类 delta）
    if (pluginHooks.hasSubscribers('gateway:responseChunk') && obj.type === 'content_block_delta' && obj.delta?.type === 'text_delta' && obj.delta.text) {
      const out = await pluginHooks.maybeRewriteChunk(obj.delta.text, { model, requestType: 'proxyOpenAIToAnthropic', affinityKey: affinityKeyForRequest(req, req.body) });
      if (out === null) return;
      if (typeof out === 'string' && out !== obj.delta.text) {
        obj = { ...obj, delta: { ...obj.delta, text: out } };
      }
    }
    await upstream.write(formatSSE({ event: obj.type, data: obj }));
    lastDownstreamWrite = Date.now();
  };

  const ensureTextBlockStarted = async () => {
    if (!textBlockStarted) {
      textBlockIndex = nextBlockIndex++;
      await emitSSE({ type: 'content_block_start', index: textBlockIndex, content_block: { type: 'text', text: '' } });
      textBlockStarted = true;
    }
  };

  const handleOpenAIChunk = async (parsed) => {
    if (parsed.error || parsed.type === 'error') {
      const failure = new Error('Upstream stream reported an error');
      failure.code = 'upstream_stream_error';
      throw failure;
    }
    if (parsed.usage || parsed.choices?.some(choice => choice?.usage) || parsed.timings) mergeOpenAIUsageFrame(lastUsage ||= {}, parsed);
    const choice = parsed.choices?.[0];
    if (choice?.finish_reason) rawFinish = choice.finish_reason;
    const delta = choice?.delta;
    if (!delta) return;
    if (typeof delta.content === 'string' && delta.content) attempt.markToken('content', textByteLength(delta.content));
    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) attempt.markToken('tool');
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) attempt.markToken('reasoning');
    // OpenAI 上游若回传 Anthropic 形状的 thinking 块，这些块在 Chat 协议里没有
    // 对应表示，丢弃即可；reasoning_content 的正常路径在上方处理，不应中断整个流。
    if (typeof delta.content === 'string' && delta.content) {
      await ensureTextBlockStarted();
      totalContent += delta.content;
      await emitSSE({
        type: 'content_block_delta',
        index: textBlockIndex,
        delta: { type: 'text_delta', text: delta.content }
      });
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        for (const event of toolAssembler.push(tc)) await emitSSE(event);
      }
    }
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
      if (thinkingBlockIndex === null) {
        thinkingBlockIndex = nextBlockIndex++;
        await emitSSE({
          type: 'content_block_start',
          index: thinkingBlockIndex,
          content_block: wireShapes.thinkingBlock('')
        });
      }
      totalContent += delta.reasoning_content;
      await emitSSE({
        type: 'content_block_delta',
        index: thinkingBlockIndex,
        delta: { type: 'thinking_delta', thinking: delta.reasoning_content }
      });
    }
  };

  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 15000;
  let pendingRead;
  let heartbeatTimer;
  const readOrHeartbeat = async () => {
    pendingRead ||= reader.read();
    if (typeof setTimeout !== 'function') {
      const plain = await pendingRead;
      if (plain) pendingRead = undefined;
      return plain;
    }
    const heartbeat = new Promise(resolve => {
      heartbeatTimer = setTimeout(() => resolve(null), Math.max(0, heartbeatIntervalMs - (Date.now() - lastDownstreamWrite)));
      heartbeatTimer.unref?.();
    });
    try {
      const result = await Promise.race([pendingRead, heartbeat]);
      if (result) pendingRead = undefined;
      return result;
    } finally {
      if (typeof clearTimeout === 'function') clearTimeout(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  };

  try {
    try {
      await emitSSE(messageStart);
      while (true) {
        upstream.assertConnected();
        const result = await readOrHeartbeat();
        upstream.assertConnected();
        if (!result) {
          await emitSSE({ type: 'ping' });
          continue;
        }
        const { done, value } = result;

        if (!done && !firstChunkTime) {
          firstChunkTime = Date.now();
          attempt.markFirstByte();
          Logger.stream(`[proxyOpenAIToAnthropic] 收到首个上游chunk: 等待耗时=${firstChunkTime - startTime}ms, chunk大小=${value.length}bytes`);
        }
        if (!done) chunkCount++;
        for (const data of readData(value, done)) {
          upstream.assertConnected();
          sseLineCount++;
          if (data === '[DONE]') {
            gotDone = true;
            Logger.stream(`[proxyOpenAIToAnthropic] 收到上游 [DONE] 事件`);
            break;
          }

          try {
            await handleOpenAIChunk(JSON.parse(data));
          } catch (e) {
            if (e?.name !== 'SyntaxError') throw e;
            jsonParseErrors++;
            Logger.warn(`[proxyOpenAIToAnthropic] JSON解析失败: data=${data.substring(0, 200)}, error=${e.message}`);
          }
        }
        if (done) break;
      }
      if (!gotDone) {
        const failure = new Error('Upstream stream ended without a completion event');
        failure.code = 'upstream_stream_incomplete';
        throw failure;
      }
    } catch (err) {
      if (upstream.isDisconnected()) {
        Logger.warn(`[proxyOpenAIToAnthropic] 上游读取中断(客户端已断开): url=${url}, model=${model}, error=${err.message}`);
      } else if (err.name === 'AbortError' || err.name === 'TimeoutError') {
        Logger.error(`[proxyOpenAIToAnthropic] 流式超时 (${UPSTREAM_STREAM_TIMEOUT}ms): url=${url}, model=${model}, 已接收 ${chunkCount} chunks`);
      } else {
        Logger.error(`[proxyOpenAIToAnthropic] 流式读取错误: ${err.message}, chunkCount=${chunkCount}`);
      }
      if (!upstream.isDisconnected()) {
        const failure = { type: 'error', error: { type: 'api_error', message: 'Upstream stream interrupted', code: 'upstream_stream_interrupted' } };
        res.write(`event: error\ndata: ${JSON.stringify(failure)}\n\n`);
        res.end();
      }
      throw err;
    } finally {
      await upstream.closeReader();
    }
    upstream.assertConnected();

    for (const event of toolAssembler.finish()) await emitSSE(event);
    const stopReason = wireShapes.anthropicStopReason(rawFinish);
    const normalized = normalizeUsageTokens(lastUsage, 'openai');
    const { promptTokens, completionTokens } = normalized;

    // 流式签名：有正文才追加；纯 tool 跳过，避免凭空 ensureTextBlockStarted
    let suffix;
    try {
      await finalizeStreamSignature(req, {
        model,
        normalized,
        providerName: provider.name,
        provider
      }, {
        format: 'anthropic',
        requestBody: openaiBody,
        hasTextContent: totalContent.length > 0 || textBlockStarted,
        hasToolCalls: toolAssembler.entries.size > 0,
        stopReason,
        emitText: async text => { suffix = text; }
      });
    } catch (e) {
      Logger.warn(`[proxyOpenAIToAnthropic] 签名生成失败: ${e.message}`);
    }
    if (suffix) {
      await ensureTextBlockStarted();
      await emitSSE({ type: 'content_block_delta', index: textBlockIndex, delta: { type: 'text_delta', text: suffix } });
    }

    // Close thinking content block if started
    if (thinkingBlockIndex !== null) {
      await emitSSE({ type: 'content_block_stop', index: thinkingBlockIndex });
    }

    // Close text content block if started
    if (textBlockStarted) {
      await emitSSE({ type: 'content_block_stop', index: textBlockIndex });
    }

    const sortedTools = [...toolAssembler.entries.values()].filter(entry => entry.opened).sort((a, b) => (b.blockIndex || 0) - (a.blockIndex || 0));
    for (const entry of sortedTools) {
      await emitSSE({ type: 'content_block_stop', index: entry.blockIndex });
    }

    const messageDelta = {
      type: 'message_delta',
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: wireShapes.anthropicUsage(lastUsage)
    };
    await emitSSE(messageDelta);

    const messageStop = { type: 'message_stop' };
    await emitSSE(messageStop);

    upstream.assertConnected();
    res.end();
    const latency = Date.now() - startTime;
    if (currentProxyInfo?.proxyId) {
      proxyPool.markProxySuccess(provider.id, currentProxyInfo.proxyId, latency);
    }
    Logger.stream(`[proxyOpenAIToAnthropic] 流式传输统计: chunkCount=${chunkCount}, sseLineCount=${sseLineCount}, jsonParseErrors=${jsonParseErrors}, contentLength=${totalContent.length}, 首chunk耗时=${firstChunkTime ? firstChunkTime - startTime : '-'}ms, toolCalls=${toolAssembler.entries.size}, 背压次数=${upstream.backpressureCount}`);
    const cacheHitRate = promptTokens > 0 ? ((normalized.cachedTokens || 0) / promptTokens * 100).toFixed(1) : 0;
    Logger.info(`[proxyOpenAIToAnthropic] 流式完成: provider=${provider.id}(${provider.name}), model=${model}, latency=${latency}ms, prompt_tokens=${promptTokens || 0}, completion_tokens=${completionTokens}, cached_tokens=${normalized.cachedTokens || 0}, cache_hit_rate=${cacheHitRate}%`);
    const metricsSnapshot = attempt.finish({
      promptTokens,
      completionTokens,
      completed: true
    });
    return { ...normalized, content: totalContent, metrics: metricsSnapshot };
  } finally {
    upstream.dispose();
  }
}

// OpenAI 非流式响应 -> Anthropic 格式
async function proxyOpenAINonStreamToAnthropic(provider, model, openaiBody, res, req, options = {}) {
  const suppressErrorResponse = !!options.suppressErrorResponse;
  const baseUrl = cleanBaseUrl(provider.base_url);
  const url = upstreamUrl(baseUrl, '/chat/completions');
  const headers = buildUpstreamHeaders(provider, req, {
    'Content-Type': 'application/json'
  });
  if (provider.api_key) {
    headers['Authorization'] = `Bearer ${provider.api_key}`;
  }
  const startTime = Date.now();
  const attempt = getRequestMetrics(req).beginAttempt({
    stream: false, model, providerId: provider.id, format: 'openai', serviceTier: openaiBody.service_tier
  });

  // 代理池支持
  const proxyRoute = await proxyPool.getProxyRoute(provider, affinityKeyForRequest(req, req.body));
  let currentProxyInfo = proxyRoute.proxyInfo;


  const { response, currentProxyInfo: finalProxyInfo } = await fetchWithProxyRetry(
    { url, headers, body: { ...openaiBody, stream: false }, timeoutMs: UPSTREAM_TIMEOUT },
    provider,
    proxyRoute,
    'proxyOpenAIToAnthropic',
    { requestContext: req._upstreamAttemptContext, model, requestType: 'proxyOpenAIToAnthropic', affinityKey: affinityKeyForRequest(req, req.body) }
  );
  currentProxyInfo = finalProxyInfo;

  const latency = Date.now() - startTime;
  if (!response.ok) {
    const fallback = options.hasMoreEndpoints && await discardEndpointErrorForFallback(response, req, res, true, 'anthropic');
    if (fallback) return fallback;
    forwardUpstreamRetryAfter(res, response.status, response);
    const data = await readUpstreamErrorBody(response);
    Logger.error(`[proxyOpenAIToAnthropic] 上游错误: provider=${provider.id}(${provider.name}), status=${response.status}, latency=${latency}ms, body=${JSON.stringify(data).substring(0, 500)}`);
    const { toAnthropicError } = require('../../utils/error-mapper');
    return respondProxyError(res, response.status, toAnthropicError(data, response.status), { suppressErrorResponse });
  }

  let data;
  try {
    data = await response.json();
  } catch (parseErr) {
    Logger.error(`[proxyOpenAIToAnthropic] 上游响应解析失败: provider=${provider.id}(${provider.name}), status=${response.status}, latency=${latency}ms, error=${parseErr.message}`);
    return respondProxyError(res, 502, {
      type: 'error', error: { type: 'api_error', message: 'Upstream returned invalid JSON' }
    }, { suppressErrorResponse, retryable: false });
  }
  if (pluginHooks.hasSubscribers('gateway:upstreamResponse') && typeof pluginHooks.applyUpstreamResponse === 'function') {
    const rewritten = await pluginHooks.applyUpstreamResponse({ status: response.status, body: data }, {
      provider: { id: provider.id, name: provider.name }, model, requestType: 'proxyOpenAIToAnthropic'
    });
    if (rewritten !== undefined && rewritten !== null) data = rewritten;
  }
  if (currentProxyInfo?.proxyId) {
    proxyPool.markProxySuccess(provider.id, currentProxyInfo.proxyId, latency);
  }

  let anthropicResp = convertOpenAIToAnthropicResponse(data, model);
  const normalized = normalizeUsageTokens(data.usage, 'openai');

  // 注入提示词回显净化：模型复述 system 注入块时，返回前剥离（仅启用注入的请求）
  if (req.apiUser?.injectPrompt) {
    scrubAnthropicResponse(anthropicResp, req.apiUser.injectPrompt);
  }
  if (pluginHooks.hasSubscribers('gateway:finalResponse') && typeof pluginHooks.applyFinalResponseHeaders === 'function') {
    const replaced = await pluginHooks.applyFinalResponseHeaders(res, { provider: { id: provider.id, name: provider.name }, model, requestType: 'proxyOpenAIToAnthropic' }, anthropicResp);
    if (replaced && typeof replaced === 'object') anthropicResp = replaced;
  }
  const recordedContent = anthropicResp.content?.map(b => b.text || '').join('') || '';
  if (data.service_tier) attempt.setServiceTier(data.service_tier);
  forwardUpstreamHeaders(res, response.headers);
  try {
    await finalizeJsonSignature(req, res, 'anthropic', anthropicResp, {
      model, normalized, providerName: provider.name, provider
    });
  } catch (e) {
    Logger.warn(`[proxyOpenAIToAnthropic] 非流式签名生成失败: ${e.message}`);
  }
  res.json(anthropicResp);
  const cacheHitRate = normalized.promptTokens > 0 ? (normalized.cachedTokens / normalized.promptTokens * 100).toFixed(1) : 0;
  Logger.info(`[proxyOpenAIToAnthropic] 非流式完成: provider=${provider.id}(${provider.name}), model=${model}, latency=${latency}ms, prompt_tokens=${normalized.promptTokens || 0}, completion_tokens=${normalized.completionTokens || 0}, cached_tokens=${normalized.cachedTokens || 0}, cache_hit_rate=${cacheHitRate}%`);
  const metricsSnapshot = attempt.finish({
    promptTokens: normalized.promptTokens,
    completionTokens: normalized.completionTokens,
    completed: true
  });
  return { ...normalized, content: recordedContent, metrics: metricsSnapshot };
}

module.exports = {
  proxyAnthropicToAnthropic,
  proxyOpenAIToAnthropic,
  proxyOpenAIStreamToAnthropic,
  proxyOpenAINonStreamToAnthropic,
};
