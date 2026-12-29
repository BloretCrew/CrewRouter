'use strict';

// 网关实现：proxyOpenAI, proxyChatToResponses

const Logger = require('../../logger');
const { createSSEDataReader } = require('../../protocol/sse');
const { normalizeUsageTokens, mergeOpenAIUsageFrame } = require('../../utils/token-normalize');
const { buildInjectedPrompt, openaiAppend, anthropicAppend, anthropicMessageAppend, responsesAppend } = require('../../utils/inject-prompt');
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
const {
  genChatCompletionId,
  ensureChatCompletionResponse,
  ensureChatCompletionChunk,
  buildChatCompletionChunk
} = require('../../utils/openai-response-normalize');
const ResponsesUpstream = require('../../utils/responses-upstream');
const { createStreamScrubber } = require('../../utils/inject-prompt-stream');
const { watchClientStreamReader } = require('../../utils/stream-reader-cleanup');
const protocolBridge = require('../../protocol/bridge');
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
// 清理 base_url 与拼接上游端点：统一走 url-validator（保留 /v1、/api/v1 版本前缀）
const { cleanBaseUrl, upstreamUrl } = require('../../utils/url-validator');

const { applyRouteParameters } = require('./route-parameters');
const { buildUpstreamHeaders, isOpenCodeUpstream, sanitizeOpenAIMessages } = require('./auth');
const { affinityKeyForRequest } = require('./cache-control');
const { discardEndpointErrorForFallback } = require('./key-fallback');
const { UPSTREAM_STREAM_TIMEOUT, UPSTREAM_TIMEOUT, fetchWithProxyRetry, forwardUpstreamRetryAfter, parseUpstreamErrorText, readUpstreamErrorBody, respondProxyError } = require('./upstream');

// 转发到上游 OpenAI 格式
async function proxyOpenAI(provider, model, body, stream, res, req, options = {}) {
  const suppressErrorResponse = !!options.suppressErrorResponse;
  const baseUrl = cleanBaseUrl(provider.base_url);
  const url = upstreamUrl(baseUrl, '/chat/completions');
  const startTime = Date.now();
  const headers = buildUpstreamHeaders(provider, req, {
    'Content-Type': 'application/json'
  });
  if (provider.api_key) {
    headers['Authorization'] = `Bearer ${provider.api_key}`;
  }

  // 代理池支持：获取代理 agent 和重试次数
  const proxyRoute = await proxyPool.getProxyRoute(provider, affinityKeyForRequest(req, req.body));
  let currentProxyInfo = proxyRoute.proxyInfo;


  let upstreamBody = {
    model: model,
    messages: body.messages,
    temperature: body.temperature,
    max_tokens: body.max_tokens,
    top_p: body.top_p,
    frequency_penalty: body.frequency_penalty,
    presence_penalty: body.presence_penalty,
    stop: body.stop,
    stream: !!stream
  };

  if (body.tools) upstreamBody.tools = body.tools;
  if (body.tool_choice) upstreamBody.tool_choice = body.tool_choice;
  if (body.response_format) upstreamBody.response_format = body.response_format;
  if (body.n) upstreamBody.n = body.n;
  if (body.stream_options) upstreamBody.stream_options = stream ? { ...body.stream_options, include_usage: true } : body.stream_options;
  // 透传 max_completion_tokens（o 系列 / 新 OpenAI 模型）
  if (body.max_completion_tokens !== undefined) {
    upstreamBody.max_completion_tokens = body.max_completion_tokens;
    // 部分上游仍只认 max_tokens，两者都给更稳妥；若上游同时拒绝则由上游报错
    if (body.max_tokens === undefined) {
      upstreamBody.max_tokens = body.max_completion_tokens;
    }
  }
  if (body.seed !== undefined) upstreamBody.seed = body.seed;
  if (body.logit_bias !== undefined) upstreamBody.logit_bias = body.logit_bias;
  if (body.user !== undefined) upstreamBody.user = body.user;
  if (body.prompt_cache_key !== undefined) upstreamBody.prompt_cache_key = body.prompt_cache_key;
  if (body.service_tier !== undefined) upstreamBody.service_tier = body.service_tier;
  // gpt-6-luna 的 Chat Completions 不支持工具与默认 reasoning_effort 并存；
  // 省略时上游会补默认值，必须显式传 none。
  if (model === 'gpt-6-luna' && body.tools?.length) {
    upstreamBody.reasoning_effort = 'none';
  } else if (body.reasoning_effort !== undefined) {
    upstreamBody.reasoning_effort = body.reasoning_effort;
  }

  // 注入提示词：插入首条 user 消息前的 meta user（复制数组，重试/换供应商不会重复拼接）
  if (req.apiUser?.injectPrompt) {
    upstreamBody.messages = openaiAppend([...(upstreamBody.messages || [])], req.apiUser.injectPrompt);
  }
  // isMeta 是 Claude Code 的私有字段，OpenAI 兼容上游（如 OpenCode Go）会因
  // 未知参数直接 400；对 OpenAI 协议出站时移除，只保留标准 role/content。
  if (Array.isArray(upstreamBody.messages)) {
    upstreamBody.messages = upstreamBody.messages.map((message) => {
      if (!message || typeof message !== 'object' || message.isMeta === undefined) return message;
      const { isMeta, ...rest } = message;
      return rest;
    });
  }
  // OpenCode Go 采用严格参数校验，客户端附带的私有字段（如 messages[n].model_id）
  // 也会导致 400；仅在目标为 OpenCode 时按 OpenAI 标准字段裁剪。
  if (isOpenCodeUpstream(provider)) {
    upstreamBody.messages = sanitizeOpenAIMessages(upstreamBody.messages);
  }

  upstreamBody = applyRouteParameters(upstreamBody, headers, options.routeParameters, 'openai', model);
  const attempt = getRequestMetrics(req).beginAttempt({
    stream: !!stream, model, providerId: provider.id, format: 'openai', serviceTier: upstreamBody.service_tier,
  });
  if (stream && !upstreamBody.stream_options) {
    upstreamBody.stream_options = { include_usage: true };
  }

  const msgCount = body.messages?.length || 0;
  Logger.info(`[proxyOpenAI] 请求: provider=${provider.id}(${provider.name}), url=${url}, model=${model}, stream=${!!stream}, messages=${msgCount}, max_tokens=${body.max_tokens ?? '-'}, temperature=${body.temperature ?? '-'}, proxy=${currentProxyInfo?.proxyUrl || 'none'}`);

  if (stream) {
    // 带代理重试的 fetch
    const { response, currentProxyInfo: finalProxyInfo } = await fetchWithProxyRetry(
      { url, headers, body: upstreamBody, timeoutMs: UPSTREAM_STREAM_TIMEOUT },
      provider,
      proxyRoute,
      'proxyOpenAI',
      { requestContext: req._upstreamAttemptContext, model, requestType: 'proxyOpenAI', affinityKey: affinityKeyForRequest(req, req.body) }
    );
    currentProxyInfo = finalProxyInfo;

    if (!response) {
      Logger.error(`[proxyOpenAI] 上游无响应(流式): provider=${provider.id}(${provider.name}), url=${url}`);
      return respondProxyError(res, 502, {
        error: { message: 'Upstream request failed: no response', type: 'server_error', code: 'upstream_error' }
      }, { suppressErrorResponse, retryable: false });
    }

    if (!response.ok) {
      const fallback = options.hasMoreEndpoints && await discardEndpointErrorForFallback(response, req, res, true);
      if (fallback) return fallback;
      forwardUpstreamRetryAfter(res, response.status, response);
      const err = await response.text();
      Logger.error(`[proxyOpenAI] 上游响应错误: provider=${provider.id}(${provider.name}), url=${url}, status=${response.status}, body=${err.substring(0, 500)}`);
      return respondProxyError(res, response.status, parseUpstreamErrorText(err, response.status), { suppressErrorResponse });
    }

    // 标记代理成功
    if (currentProxyInfo?.proxyId) {
      proxyPool.markProxySuccess(provider.id, currentProxyInfo.proxyId, Date.now() - startTime);
    }
    forwardUpstreamHeaders(res, response.headers);

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-store');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (pluginHooks.hasSubscribers('gateway:finalResponse') && typeof pluginHooks.applyFinalResponseHeaders === 'function') {
      await pluginHooks.applyFinalResponseHeaders(res, { provider: { id: provider.id, name: provider.name }, model, requestType: 'proxyOpenAI' });
    }
    res.flushHeaders();

    Logger.stream(`[proxyOpenAI] SSE 头已发送, 开始流式传输: provider=${provider.id}(${provider.name}), model=${model}, url=${url}`);

    const reader = response.body.getReader();
    const upstream = watchClientStreamReader(reader, res, req._requestLifecycle?.signal, count => {
      Logger.warn(`[proxyOpenAI] 背压等待drain: provider=${provider.id}, model=${model}, 累计=${count}次`);
    });
    const readData = createSSEDataReader();
    let totalContent = '';
    let lastUsage = null;
    let hasToolCalls = false;
    let finishReason = null;
    const pendingFinishChunks = [];
    const streamChunkId = genChatCompletionId();
    const streamCreated = Math.floor(Date.now() / 1000);
    const streamNormLog = { logged: false };
    let chunkCount = 0;
    let sseLineCount = 0;
    let jsonParseErrors = 0;
    let firstChunkTime = null;
    let gotDone = false;
    const streamScrubber = createStreamScrubber(req.apiUser?.injectPrompt);

    const { write, assertConnected: assertClientConnected } = upstream;

    // 归一化并写出流式 chunk（补全 id/object/created/model，兼容严格 SDK）
    const writeNormalizedChunk = async (dataStr) => {
      try {
        // 插件 gateway:responseChunk 钩子：改写/丢弃 SSE 数据帧
        let frame = dataStr;
        if (pluginHooks.hasSubscribers('gateway:responseChunk')) {
          const out = await pluginHooks.maybeRewriteChunk(dataStr, { model, requestType: 'proxyOpenAI', affinityKey: affinityKeyForRequest(req, req.body) });
          if (!out) return; // 空字符串视为丢弃该帧
          frame = out;
        }
        const parsed = JSON.parse(frame);
        if (parsed.error) {
          const failure = new Error('Upstream stream reported an error');
          failure.code = 'upstream_stream_error';
          throw failure;
        }
        const delta = parsed.choices?.[0]?.delta;
        const originalContent = delta?.content || '';
        const content = streamScrubber.feed(originalContent);
        if (delta && originalContent !== content) {
          parsed.choices[0].delta.content = content;
        }
        if (delta && (content || delta.reasoning_content || (Array.isArray(delta.tool_calls) && delta.tool_calls.length))) {
          attempt.markToken(content ? 'content' : (delta.reasoning_content ? 'reasoning' : 'tool'),
            content ? textByteLength(content) : 0);
        }
        if (parsed.service_tier) attempt.setServiceTier(parsed.service_tier);
        totalContent += content;
        if (Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0) hasToolCalls = true;
        if (parsed.choices?.[0]?.finish_reason) finishReason = parsed.choices[0].finish_reason;
        if (parsed.usage || parsed.choices?.some(choice => choice?.usage) || parsed.timings) mergeOpenAIUsageFrame(lastUsage ||= {}, parsed);
        const normalizedChunk = ensureChatCompletionChunk(parsed, {
          id: streamChunkId,
          created: streamCreated,
          model,
          logPrefix: `proxyOpenAI/${provider.id}`,
          logOnceRef: streamNormLog
        });
        if (parsed.choices?.some(choice => choice.finish_reason != null)) {
          pendingFinishChunks.push(normalizedChunk);
          return;
        }
        if (pendingFinishChunks.length && !(parsed.choices?.length)) {
          pendingFinishChunks.push(normalizedChunk);
          return;
        }
        await write(`data: ${JSON.stringify(normalizedChunk)}\n\n`);
      } catch (e) {
        if (e?.name !== 'SyntaxError') throw e;
          jsonParseErrors++;
        Logger.warn(`[proxyOpenAI] JSON解析失败: data=${dataStr.substring(0, 200)}, error=${e.message}`);
        await write(`data: ${dataStr}\n\n`);
      }
    };

    try {
      try {
        while (true) {
          assertClientConnected();
          const { done, value } = await reader.read();
          assertClientConnected();

          if (!done && !firstChunkTime) {
            firstChunkTime = Date.now();
            attempt.markFirstByte();
            Logger.stream(`[proxyOpenAI] 收到首个上游chunk: 等待耗时=${firstChunkTime - startTime}ms, chunk大小=${value.length}bytes`);
          }
          if (!done) chunkCount++;
          for (const data of readData(value, done)) {
            assertClientConnected();
            sseLineCount++;
            if (data === '[DONE]') {
              Logger.stream(`[proxyOpenAI] 收到上游 [DONE] 事件`);
              gotDone = true;
              continue;
            }
            await writeNormalizedChunk(data);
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
          Logger.warn(`[proxyOpenAI] 上游读取中断(客户端已断开): url=${url}, model=${model}, error=${err.message}`);
        } else if (err.name === 'AbortError' || err.name === 'TimeoutError') {
          Logger.error(`[proxyOpenAI] 流式超时 (${UPSTREAM_STREAM_TIMEOUT}ms): url=${url}, model=${model}, 已接收 ${chunkCount} chunks`);
        } else {
          Logger.error(`[proxyOpenAI] 流式读取错误: url=${url}, model=${model}, error=${err.message}, chunkCount=${chunkCount}`);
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

      assertClientConnected();
      const residualScrubbed = streamScrubber.flush();
      if (residualScrubbed) {
        await write(`data: ${JSON.stringify(buildChatCompletionChunk({ id: streamChunkId, created: streamCreated, model, delta: { content: residualScrubbed } }))}\n\n`);
        totalContent += residualScrubbed;
      }
      const latency = Date.now() - startTime;
      const normalized = normalizeUsageTokens(lastUsage, 'openai');

      // 流式签名：headers 已 flush，仅按智能跳过决定是否追加 content
      if (gotDone) {
        let suffix;
        try {
          await finalizeStreamSignature(req, { model, normalized, providerName: provider.name, provider }, {
            format: 'openai',
            requestBody: body,
            hasTextContent: totalContent.length > 0,
            hasToolCalls,
            finishReason,
            emitText: async text => { suffix = text; }
          });
        } catch (e) {
          Logger.warn(`[proxyOpenAI] 签名生成失败: ${e.message}`);
        }
        assertClientConnected();
        if (suffix) {
          const sigChunk = JSON.stringify(buildChatCompletionChunk({
            id: streamChunkId, created: streamCreated, model, delta: { content: suffix }
          }));
          await write(`data: ${sigChunk}\n\n`);
        }
        for (const chunk of pendingFinishChunks) {
          await write(`data: ${JSON.stringify(chunk)}\n\n`);
        }
        await write('data: [DONE]\n\n');
      }

      assertClientConnected();
      res.end();
      Logger.stream(`[proxyOpenAI] 流式传输统计: chunkCount=${chunkCount}, sseLineCount=${sseLineCount}, jsonParseErrors=${jsonParseErrors}, contentLength=${totalContent.length}, 首chunk耗时=${firstChunkTime ? firstChunkTime - startTime : '-'}ms, 背压次数=${upstream.backpressureCount}`);
      const cacheHitRate = normalized.promptTokens > 0 ? (normalized.cachedTokens / normalized.promptTokens * 100).toFixed(1) : 0;
      Logger.info(`[proxyOpenAI] 流式完成: provider=${provider.id}(${provider.name}), model=${model}, latency=${latency}ms, prompt_tokens=${normalized.promptTokens || 0}, completion_tokens=${normalized.completionTokens || 0}, cached_tokens=${normalized.cachedTokens || 0}, cache_hit_rate=${cacheHitRate}%`);
      const metricsSnapshot = attempt.finish({
        promptTokens: normalized.promptTokens,
        completionTokens: normalized.completionTokens,
        completed: gotDone
      });
      return { ...normalized, content: totalContent, metrics: metricsSnapshot };
    } finally {
      upstream.dispose();
    }
  } else {
    // 非流式请求：带代理重试的 fetch
    const { response, currentProxyInfo: finalProxyInfo } = await fetchWithProxyRetry(
      { url, headers, body: upstreamBody, timeoutMs: UPSTREAM_TIMEOUT },
      provider,
      proxyRoute,
      'proxyOpenAI',
      { requestContext: req._upstreamAttemptContext, model, requestType: 'proxyOpenAI', affinityKey: affinityKeyForRequest(req, req.body) }
    );
    currentProxyInfo = finalProxyInfo;

    const latency = Date.now() - startTime;
    if (!response) {
      Logger.error(`[proxyOpenAI] 上游无响应: provider=${provider.id}(${provider.name}), url=${url}, latency=${latency}ms`);
      return respondProxyError(res, 502, {
        error: { message: 'Upstream request failed: no response', type: 'server_error', code: 'upstream_error' }
      }, { suppressErrorResponse, retryable: false });
    }

    if (!response.ok) {
      const fallback = options.hasMoreEndpoints && await discardEndpointErrorForFallback(response, req, res, true);
      if (fallback) return fallback;
      forwardUpstreamRetryAfter(res, response.status, response);
      const data = await readUpstreamErrorBody(response);
      Logger.error(`[proxyOpenAI] 上游响应错误: provider=${provider.id}(${provider.name}), url=${url}, status=${response.status}, latency=${latency}ms, body=${JSON.stringify(data).substring(0, 500)}`);
      return respondProxyError(res, response.status, data, { suppressErrorResponse });
    }

    let data;
    try {
      data = await response.json();
    } catch (parseErr) {
      Logger.error(`[proxyOpenAI] 上游响应解析失败: provider=${provider.id}(${provider.name}), url=${url}, status=${response.status}, latency=${latency}ms, error=${parseErr.message}`);
      return respondProxyError(res, 502, {
        error: { message: 'Upstream returned invalid JSON', type: 'server_error', code: 'upstream_error' }
      }, { suppressErrorResponse, retryable: false });
    }

    // 插件 gateway:upstreamResponse 钩子：改写上游返回的响应体
    if (pluginHooks.hasSubscribers('gateway:upstreamResponse')) {
      const out = await pluginHooks.apply('gateway:upstreamResponse', { status: response.status, body: data }, {
        provider: { id: provider.id, name: provider.name },
        model,
        requestType: 'proxyOpenAI',
      });
      if (out?.body !== undefined && out.body !== null) data = out.body;
    }

    // 标记代理成功
    if (currentProxyInfo?.proxyId) {
      proxyPool.markProxySuccess(provider.id, currentProxyInfo.proxyId, latency);
    }

    // 补全 id/object/created/model，避免严格 SDK（如 Grok Build）反序列化失败
    data = ensureChatCompletionResponse(data, {
      model,
      fallbackId: genChatCompletionId(),
      logPrefix: `proxyOpenAI/${provider.id}`
    });

    const usageSnapshot = {};
    mergeOpenAIUsageFrame(usageSnapshot, data);
    const normalized = normalizeUsageTokens(usageSnapshot, 'openai');
    // 插件 gateway:finalResponse 钩子：追加自定义响应头，并按需替换最终响应体
    const finalOpenAiMeta = { provider: { id: provider.id, name: provider.name }, model, requestType: 'proxyOpenAI' };
    const finalOpenAiData = await pluginHooks.applyFinalResponseHeaders(res, finalOpenAiMeta, data);
    if (finalOpenAiData !== undefined) data = finalOpenAiData;
    // 注入提示词回显净化：模型复述 system 注入块时，返回前剥离（仅启用注入的请求）
    if (req.apiUser?.injectPrompt) {
      scrubOpenAiChatCompletion(data, req.apiUser.injectPrompt);
    }
    const recordedContent = data.choices?.[0]?.message?.content || '';
    if (data.service_tier) attempt.setServiceTier(data.service_tier);
    forwardUpstreamHeaders(res, response.headers);
    try {
      await finalizeJsonSignature(req, res, 'openai', data, {
        model, normalized, providerName: provider.name, provider
      });
    } catch (e) {
      Logger.warn(`[proxyOpenAI] 非流式签名生成失败: ${e.message}`);
    }
    res.json(data);
    const cacheHitRate = normalized.promptTokens > 0 ? (normalized.cachedTokens / normalized.promptTokens * 100).toFixed(1) : 0;
    Logger.info(`[proxyOpenAI] 非流式完成: provider=${provider.id}(${provider.name}), model=${model}, latency=${latency}ms, id=${data.id}, prompt_tokens=${normalized.promptTokens || 0}, completion_tokens=${normalized.completionTokens || 0}, cached_tokens=${normalized.cachedTokens || 0}, cache_hit_rate=${cacheHitRate}%`);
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

/**
 * 转发到上游 Responses 格式（Chat 客户端 → /v1/responses → Chat 响应）
 * 当供应商 format=responses（原生只支持 OpenAI Responses API）时，
 * 将 OpenAI Chat 请求转换为 Responses 请求打给上游 /v1/responses，
 * 再把上游的 Responses 响应转换回 chat.completion。
 */
async function proxyChatToResponses(provider, model, body, stream, res, req, options = {}) {
  const suppressErrorResponse = !!options.suppressErrorResponse;
  const baseUrl = cleanBaseUrl(provider.base_url);
  const url = upstreamUrl(baseUrl, '/responses');
  const startTime = Date.now();
  const headers = buildUpstreamHeaders(provider, req, {
    'Content-Type': 'application/json'
  });
  if (provider.api_key) {
    headers['Authorization'] = `Bearer ${provider.api_key}`;
  }

  const proxyRoute = await proxyPool.getProxyRoute(provider, affinityKeyForRequest(req, req.body));
  let currentProxyInfo = proxyRoute.proxyInfo;

  let upstreamBody = protocolBridge.encodeRequest('responses', protocolBridge.decodeRequest('openai', { ...body, model, stream: !!stream }), { quirks: protocolBridge.getDialectCapability('responses').quirks });
  upstreamBody = applyRouteParameters(upstreamBody, headers, options.routeParameters, 'responses', model);
  const attempt = getRequestMetrics(req).beginAttempt({
    stream: !!stream, model, providerId: provider.id, format: 'responses',
    serviceTier: options.routeParameters?.settings.fast ? upstreamBody.service_tier : body.service_tier,
  });
  // 注入提示词：放入 Responses input 首条 user 前的 meta user
  if (req.apiUser?.injectPrompt) {
    upstreamBody.input = responsesAppend(upstreamBody.input, req.apiUser.injectPrompt);
  }
  const msgCount = body.messages?.length || 0;
  Logger.info(`[proxyChatToResponses] 请求: provider=${provider.id}(${provider.name}), url=${url}, model=${model}, stream=${!!stream}, messages=${msgCount}, proxy=${currentProxyInfo?.proxyUrl || 'none'}`);

  const { response, currentProxyInfo: finalProxyInfo } = await fetchWithProxyRetry(
    { url, headers, body: upstreamBody, timeoutMs: stream ? UPSTREAM_STREAM_TIMEOUT : UPSTREAM_TIMEOUT },
    provider,
    proxyRoute,
    'proxyChatToResponses',
    { requestContext: req._upstreamAttemptContext, model, requestType: 'proxyChatToResponses', affinityKey: affinityKeyForRequest(req, req.body) }
  );
  currentProxyInfo = finalProxyInfo;

  if (!response) {
    Logger.error(`[proxyChatToResponses] 上游无响应: provider=${provider.id}(${provider.name}), url=${url}`);
    return respondProxyError(res, 502, {
      error: { message: 'Upstream request failed: no response', type: 'server_error', code: 'upstream_error' }
    }, { suppressErrorResponse, retryable: false });
  }

  if (!response.ok) {
    const fallback = options.hasMoreEndpoints && await discardEndpointErrorForFallback(response, req, res, true);
    if (fallback) return fallback;
    forwardUpstreamRetryAfter(res, response.status, response);
    const errText = await response.text();
    Logger.error(`[proxyChatToResponses] 上游响应错误: provider=${provider.id}(${provider.name}), url=${url}, status=${response.status}, body=${errText.substring(0, 500)}`);
    let errBody = null;
    try { errBody = JSON.parse(errText); } catch { errBody = null; }
    const bodyOut = errBody?.error ? errBody : {
      error: {
        message: typeof errText === 'string' && errText ? errText.slice(0, 2000) : 'Upstream request failed',
        type: 'server_error',
        code: 'upstream_error'
      }
    };
    return respondProxyError(res, response.status, bodyOut, { suppressErrorResponse });
  }

  if (currentProxyInfo?.proxyId) {
    proxyPool.markProxySuccess(provider.id, currentProxyInfo.proxyId, Date.now() - startTime);
  }

  // 流式：Responses SSE → chat.completion.chunk SSE
  if (stream) {
    forwardUpstreamHeaders(res, response.headers);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-store');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (pluginHooks.hasSubscribers('gateway:finalResponse') && typeof pluginHooks.applyFinalResponseHeaders === 'function') {
      await pluginHooks.applyFinalResponseHeaders(res, { provider: { id: provider.id, name: provider.name }, model, requestType: 'proxyChatToResponses' });
    }
    res.flushHeaders();
    Logger.stream(`[proxyChatToResponses] SSE 头已发送, 开始流式传输: provider=${provider.id}(${provider.name}), model=${model}, url=${url}`);

    const { content, normalized } = await ResponsesUpstream.streamResponsesAsChatCompletion(response.body, res, {
      model,
      signal: req._requestLifecycle?.signal,
      logPrefix: 'proxyChatToResponses',
      scrubber: createStreamScrubber(req.apiUser?.injectPrompt),
      onFirstByte: () => attempt.markFirstByte(),
      onToken: (kind, bytes) => attempt.markToken(kind, bytes),
      rewriteText: async text => {
        if (!pluginHooks.hasSubscribers('gateway:responseChunk')) return text;
        return pluginHooks.maybeRewriteChunk(text, { model, requestType: 'proxyChatToResponses', affinityKey: affinityKeyForRequest(req, req.body) });
      },
      onBeforeFinish: async ({ hasTextContent, hasToolCalls, finishReason, normalized }) => {
        let captured = null;
        try {
          await finalizeStreamSignature(req, { model, normalized, providerName: provider.name, provider }, {
            format: 'openai',
            requestBody: body,
            hasTextContent,
            hasToolCalls,
            finishReason,
            emitText: async text => { captured = text; }
          });
        } catch (e) {
          Logger.warn(`[proxyChatToResponses] 签名生成失败: ${e.message}`);
        }
        return captured;
      }
    });

    const { promptTokens, completionTokens } = normalized;
    const metricsSnapshot = attempt.finish({ promptTokens, completionTokens, cacheCreationTokens: normalized.cacheCreationTokens ?? null, reasoningTokens: normalized.reasoningTokens ?? null, completed: true });
    return { ...normalized, content, metrics: metricsSnapshot };
  }

  // 非流式：Responses → chat.completion
  let data = await response.json();
  if (pluginHooks.hasSubscribers('gateway:upstreamResponse')) {
    data = await pluginHooks.applyUpstreamResponse({ status: response.status, body: data }, {
      provider: { id: provider.id, name: provider.name }, model, requestType: 'proxyChatToResponses'
    });
  }
  const latency = Date.now() - startTime;
  let completion = ResponsesUpstream.responsesToChatCompletion(data, { model });
  const normalized = normalizeUsageTokens(data?.usage, 'openai');
  // 注入提示词回显净化：返回体与入库内容同步剥离（仅启用注入的请求）
  if (req.apiUser?.injectPrompt) {
    scrubOpenAiChatCompletion(completion, req.apiUser.injectPrompt);
  }
  const storedContent = req.apiUser?.injectPrompt
    ? scrubInjectedEcho(ResponsesUpstream.extractResponsesText(data), { exactText: req.apiUser.injectPrompt })
    : ResponsesUpstream.extractResponsesText(data);
  if (data.service_tier) attempt.setServiceTier(data.service_tier);
  forwardUpstreamHeaders(res, response.headers);
  try {
    await finalizeJsonSignature(req, res, 'openai', completion, {
      model, normalized, providerName: provider.name, provider
    });
  } catch (e) {
    Logger.warn(`[proxyChatToResponses] 签名生成失败: ${e.message}`);
  }
  const finalChatMeta = { provider: { id: provider.id, name: provider.name }, model, requestType: 'proxyChatToResponses' };
  const finalChatData = await pluginHooks.applyFinalResponseHeaders(res, finalChatMeta, completion);
  if (finalChatData !== undefined) completion = finalChatData;
  res.json(completion);
  Logger.info(`[proxyChatToResponses] 非流式完成: provider=${provider.id}(${provider.name}), model=${model}, latency=${latency}ms, prompt_tokens=${normalized.promptTokens}, completion_tokens=${normalized.completionTokens}`);
  const metricsSnapshot = attempt.finish({
    promptTokens: normalized.promptTokens,
    completionTokens: normalized.completionTokens,
    completed: true
  });
  return { ...normalized, content: storedContent, metrics: metricsSnapshot };
}

module.exports = {
  proxyOpenAI,
  proxyChatToResponses,
};
