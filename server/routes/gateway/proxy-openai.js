'use strict';

// 网关实现：proxyOpenAI, proxyChatToResponses

const Logger = require('../../logger');
const { normalizeUsageTokens } = require('../../utils/token-normalize');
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
const { createRequestLifecycle, combineAbortSignals, waitForResponseDrain } = require('../../utils/request-lifecycle');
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
// 清理 base_url 与拼接上游端点：统一走 url-validator（保留 /v1、/api/v1 版本前缀）
const { cleanBaseUrl, upstreamUrl } = require('../../utils/url-validator');

const { buildUpstreamHeaders, isOpenCodeUpstream, sanitizeOpenAIMessages } = require('./auth');
const { affinityKeyForRequest } = require('./cache-control');
const { MAX_UPSTREAM_ATTEMPTS, UPSTREAM_STREAM_TIMEOUT, UPSTREAM_TIMEOUT, fetchWithProxyRetry, forwardUpstreamRetryAfter, parseUpstreamErrorText, readUpstreamErrorBody, respondProxyError } = require('./upstream');

// 转发到上游 OpenAI 格式
async function proxyOpenAI(provider, model, body, stream, res, req, options = {}) {
  const suppressErrorResponse = !!options.suppressErrorResponse;
  const baseUrl = cleanBaseUrl(provider.base_url);
  const url = upstreamUrl(baseUrl, '/chat/completions');
  const startTime = Date.now();
  const attempt = getRequestMetrics(req).beginAttempt({
    stream: !!stream, model, providerId: provider.id, format: 'openai', serviceTier: body.service_tier
  });
  const headers = buildUpstreamHeaders(provider, req, {
    'Content-Type': 'application/json'
  });
  if (provider.api_key) {
    headers['Authorization'] = `Bearer ${provider.api_key}`;
  }

  // 代理池支持：获取代理 agent 和重试次数
  const proxyInfo = await proxyPool.getProxyAgent(provider, affinityKeyForRequest(req, req.body));
  const proxyList = await proxyPool.getProxies(provider);
  const maxRetries = Math.min(MAX_UPSTREAM_ATTEMPTS, Math.max(proxyList.length || 1, 1));
  let currentProxyInfo = proxyInfo;


  const upstreamBody = {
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
  if (body.stream_options) upstreamBody.stream_options = body.stream_options;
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
  // gpt-6-luna 的 Chat Completions 不支持同时使用工具和 reasoning_effort。
  if (body.reasoning_effort !== undefined && !(model === 'gpt-6-luna' && body.tools?.length)) {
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

  if (stream && !upstreamBody.stream_options) {
    upstreamBody.stream_options = { include_usage: true };
  }

  const msgCount = body.messages?.length || 0;
  Logger.info(`[proxyOpenAI] 请求: provider=${provider.id}(${provider.name}), url=${url}, model=${model}, stream=${!!stream}, messages=${msgCount}, max_tokens=${body.max_tokens ?? '-'}, temperature=${body.temperature ?? '-'}, proxy=${currentProxyInfo?.proxyUrl || 'none'}`);

  if (stream) {
    // 带代理重试的 fetch
    const { response, currentProxyInfo: finalProxyInfo } = await fetchWithProxyRetry(
      (proxyInfo) => ({
        url,
        method: 'POST',
        headers,
        body: JSON.stringify(upstreamBody),
        signal: AbortSignal.timeout(UPSTREAM_STREAM_TIMEOUT),
        agent: proxyInfo?.agent
      }),
      provider,
      currentProxyInfo,
      maxRetries,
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
    res.flushHeaders();

    Logger.stream(`[proxyOpenAI] SSE 头已发送, 开始流式传输: provider=${provider.id}(${provider.name}), model=${model}, url=${url}`);

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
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
    let clientDisconnected = false;
    let backpressureCount = 0;
    let gotDone = false;
    const streamScrubber = createStreamScrubber(req.apiUser?.injectPrompt);

    // 检测客户端断开连接
    res.once('close', () => {
      clientDisconnected = true;
      Logger.stream(`[proxyOpenAI] 客户端断开连接: provider=${provider.id}, model=${model}, 已接收 ${chunkCount} 个chunk, ${sseLineCount} 行SSE`);
    });

    // 背压处理：等待 drain 事件后再继续，支持客户端断开中断
    const writeWithDrain = (data) => {
      if (clientDisconnected || res.destroyed || res.writableEnded) return false;
      const ok = res.write(data);
      if (!ok) {
        backpressureCount++;
        if (backpressureCount <= 3 || backpressureCount % 10 === 0) {
          Logger.warn(`[proxyOpenAI] 背压等待drain: provider=${provider.id}, model=${model}, 累计=${backpressureCount}次`);
        }
      }
      return ok;
    };

    const waitForDrain = () => waitForResponseDrain(res, req._requestLifecycle?.signal);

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
          attempt.markToken(content ? 'content' : (delta.reasoning_content ? 'reasoning' : 'tool'));
        }
        if (parsed.service_tier) attempt.setServiceTier(parsed.service_tier);
        totalContent += content;
        if (Array.isArray(delta?.tool_calls) && delta.tool_calls.length > 0) hasToolCalls = true;
        if (parsed.choices?.[0]?.finish_reason) finishReason = parsed.choices[0].finish_reason;
        if (parsed.usage) lastUsage = parsed.usage;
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
        const ok = writeWithDrain(`data: ${JSON.stringify(normalizedChunk)}\n\n`);
        if (!ok) await waitForDrain();
      } catch (e) {
        if (e?.name !== 'SyntaxError') throw e;
          jsonParseErrors++;
        Logger.warn(`[proxyOpenAI] JSON解析失败: data=${dataStr.substring(0, 200)}, error=${e.message}`);
        const ok = writeWithDrain(`data: ${dataStr}\n\n`);
        if (!ok) await waitForDrain();
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (clientDisconnected) {
          Logger.stream(`[proxyOpenAI] 客户端已断开, 停止读取上游: provider=${provider.id}, model=${model}`);
          break;
        }

        if (!firstChunkTime) {
          firstChunkTime = Date.now();
          attempt.markFirstByte();
          Logger.stream(`[proxyOpenAI] 收到首个上游chunk: 等待耗时=${firstChunkTime - startTime}ms, chunk大小=${value.length}bytes`);
        }
        chunkCount++;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          if (line.startsWith('data:')) {
            sseLineCount++;
            const data = line.slice(5).replace(/^ /, '').trim();
            if (data === '[DONE]') {
              Logger.stream(`[proxyOpenAI] 收到上游 [DONE] 事件`);
              gotDone = true;
              continue;
            }
            await writeNormalizedChunk(data);
          }
        }
      }

      // Process any residual data left in the buffer
      if (buffer.trim() && !clientDisconnected) {
        Logger.stream(`[proxyOpenAI] 处理残余缓冲区: ${buffer.length} bytes`);
        const lines = buffer.split('\n');
        for (const line of lines) {
          if (line.startsWith('data:')) {
            sseLineCount++;
            const data = line.slice(5).replace(/^ /, '').trim();
            if (data === '[DONE]') {
              gotDone = true;
              continue;
            }
            await writeNormalizedChunk(data);
          }
        }
      }
      if (!gotDone && !clientDisconnected) {
        const failure = new Error('Upstream stream ended without a completion event');
        failure.code = 'upstream_stream_incomplete';
        throw failure;
      }
    } catch (err) {
      if (err.name === 'AbortError' || err.name === 'TimeoutError') {
        Logger.error(`[proxyOpenAI] 流式超时 (${UPSTREAM_STREAM_TIMEOUT}ms): url=${url}, model=${model}, 已接收 ${chunkCount} chunks`);
      } else if (clientDisconnected) {
        Logger.warn(`[proxyOpenAI] 上游读取中断(客户端已断开): url=${url}, model=${model}, error=${err.message}`);
      } else {
        Logger.error(`[proxyOpenAI] 流式读取错误: url=${url}, model=${model}, error=${err.message}, chunkCount=${chunkCount}`);
      }
      if (!res.destroyed && !res.writableEnded) {
        const failure = { type: 'error', error: { type: 'api_error', message: 'Upstream stream interrupted', code: 'upstream_stream_interrupted' } };
        res.write(`event: error\ndata: ${JSON.stringify(failure)}\n\n`);
        res.end();
      }
      throw err;
    } finally {
      await reader.cancel?.().catch(() => {});
      reader.releaseLock?.();
    }

    const residualScrubbed = streamScrubber.flush();
    if (residualScrubbed && !clientDisconnected) {
      const ok = writeWithDrain(`data: ${JSON.stringify(buildChatCompletionChunk({ id: streamChunkId, created: streamCreated, model, delta: { content: residualScrubbed } }))}\n\n`);
      if (!ok) await waitForDrain();
      totalContent += residualScrubbed;
    }
    const latency = Date.now() - startTime;
    const normalized = normalizeUsageTokens(lastUsage, 'openai');

    // 流式签名：headers 已 flush，仅按智能跳过决定是否追加 content
    if (gotDone && !clientDisconnected) {
      try {
        await finalizeStreamSignature(req, { model, normalized, providerName: provider.name, provider }, {
          format: 'openai',
          requestBody: body,
          hasTextContent: totalContent.length > 0,
          hasToolCalls,
          finishReason,
          emitText: async text => {
            const sigChunk = JSON.stringify(buildChatCompletionChunk({
              id: streamChunkId,
              created: streamCreated,
              model,
              delta: { content: text }
            }));
            const ok = writeWithDrain(`data: ${sigChunk}\n\n`);
            if (!ok) await waitForDrain();
          }
        });
      } catch (e) {
        Logger.warn(`[proxyOpenAI] 签名生成失败: ${e.message}`);
      }
      for (const chunk of pendingFinishChunks) {
        const ok = writeWithDrain(`data: ${JSON.stringify(chunk)}\n\n`);
        if (!ok) await waitForDrain();
      }
      writeWithDrain('data: [DONE]\n\n');
    }

    res.end();
    Logger.stream(`[proxyOpenAI] 流式传输统计: chunkCount=${chunkCount}, sseLineCount=${sseLineCount}, jsonParseErrors=${jsonParseErrors}, contentLength=${totalContent.length}, 首chunk耗时=${firstChunkTime ? firstChunkTime - startTime : '-'}ms, 客户端断开=${clientDisconnected}, 背压次数=${backpressureCount}`);
    const cacheHitRate = normalized.promptTokens > 0 ? (normalized.cachedTokens / normalized.promptTokens * 100).toFixed(1) : 0;
    Logger.info(`[proxyOpenAI] 流式完成: provider=${provider.id}(${provider.name}), model=${model}, latency=${latency}ms, prompt_tokens=${normalized.promptTokens || 0}, completion_tokens=${normalized.completionTokens || 0}, cached_tokens=${normalized.cachedTokens || 0}, cache_hit_rate=${cacheHitRate}%`);
    const metricsSnapshot = attempt.finish({
      promptTokens: normalized.promptTokens,
      completionTokens: normalized.completionTokens,
      completed: gotDone && !clientDisconnected
    });
    return { ...normalized, content: totalContent, metrics: metricsSnapshot };
  } else {
    // 非流式请求：带代理重试的 fetch
    const { response, currentProxyInfo: finalProxyInfo } = await fetchWithProxyRetry(
      (proxyInfo) => ({
        url,
        method: 'POST',
        headers,
        body: JSON.stringify(upstreamBody),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT),
        agent: proxyInfo?.agent
      }),
      provider,
      currentProxyInfo,
      maxRetries,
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
      forwardUpstreamRetryAfter(res, response.status, response);
      const data = await readUpstreamErrorBody(response);
      Logger.error(`[proxyOpenAI] 上游响应错误: provider=${provider.id}(${provider.name}), url=${url}, status=${response.status}, latency=${latency}ms, body=${JSON.stringify(data).substring(0, 500)}`);
      return respondProxyError(res, response.status, data, { suppressErrorResponse });
    }

    let data;
    try {
      data = JSON.parse(await response.text());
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

    const normalized = normalizeUsageTokens(data.usage, 'openai');
    // 插件 gateway:finalResponse 钩子：追加自定义响应头
    await pluginHooks.applyFinalResponseHeaders(res, { provider: { id: provider.id }, model, requestType: 'proxyOpenAI' });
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
  const attempt = getRequestMetrics(req).beginAttempt({
    stream: !!stream, model, providerId: provider.id, format: 'responses', serviceTier: body.service_tier
  });
  const headers = buildUpstreamHeaders(provider, req, {
    'Content-Type': 'application/json'
  });
  if (provider.api_key) {
    headers['Authorization'] = `Bearer ${provider.api_key}`;
  }

  const proxyInfo = await proxyPool.getProxyAgent(provider, affinityKeyForRequest(req, req.body));
  const proxyList = await proxyPool.getProxies(provider);
  const maxRetries = Math.min(MAX_UPSTREAM_ATTEMPTS, Math.max(proxyList.length || 1, 1));
  let currentProxyInfo = proxyInfo;

  const upstreamBody = protocolBridge.encodeRequest('responses', protocolBridge.decodeRequest('openai', { ...body, model, stream: !!stream }), { quirks: protocolBridge.getDialectCapability('responses').quirks });
  // 注入提示词：放入 Responses input 首条 user 前的 meta user
  if (req.apiUser?.injectPrompt) {
    upstreamBody.input = responsesAppend(upstreamBody.input, req.apiUser.injectPrompt);
  }
  const msgCount = body.messages?.length || 0;
  Logger.info(`[proxyChatToResponses] 请求: provider=${provider.id}(${provider.name}), url=${url}, model=${model}, stream=${!!stream}, messages=${msgCount}, proxy=${currentProxyInfo?.proxyUrl || 'none'}`);

  const { response, currentProxyInfo: finalProxyInfo } = await fetchWithProxyRetry(
    (proxyInfo) => ({
      url,
      method: 'POST',
      headers,
      body: JSON.stringify(upstreamBody),
      signal: AbortSignal.timeout(stream ? UPSTREAM_STREAM_TIMEOUT : UPSTREAM_TIMEOUT),
      agent: proxyInfo?.agent
    }),
    provider,
    currentProxyInfo,
    maxRetries,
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
    res.flushHeaders();
    Logger.stream(`[proxyChatToResponses] SSE 头已发送, 开始流式传输: provider=${provider.id}(${provider.name}), model=${model}, url=${url}`);

    const { content, usage } = await ResponsesUpstream.streamResponsesAsChatCompletion(response.body, res, {
      model,
      logPrefix: 'proxyChatToResponses',
      scrubber: createStreamScrubber(req.apiUser?.injectPrompt),
      onFirstByte: () => attempt.markFirstByte(),
      onToken: kind => attempt.markToken(kind),
      onBeforeFinish: async ({ hasTextContent, hasToolCalls, finishReason, usage: finalUsage }) => {
        const u = finalUsage || {};
        const normalized = {
          promptTokens: u.input_tokens || 0,
          completionTokens: u.output_tokens || 0,
          cachedTokens: u.cached_tokens || u.input_tokens_details?.cached_tokens || 0
        };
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

    const streamUsage = usage || {};
    const promptTokens = streamUsage.input_tokens || 0;
    const completionTokens = streamUsage.output_tokens || 0;
    const cachedTokens = streamUsage.cached_tokens
      || streamUsage.input_tokens_details?.cached_tokens
      || streamUsage.prompt_tokens_details?.cached_tokens
      || 0;
    const metricsSnapshot = attempt.finish({ promptTokens, completionTokens, completed: true });
    return { promptTokens, completionTokens, cachedTokens, content, metrics: metricsSnapshot };
  }

  // 非流式：Responses → chat.completion
  const data = await response.json();
  const latency = Date.now() - startTime;
  const completion = ResponsesUpstream.responsesToChatCompletion(data, { model });
  const usage = data?.usage || {};
  const normalized = {
    promptTokens: usage.input_tokens || 0,
    completionTokens: usage.output_tokens || 0,
    cachedTokens: usage.cached_tokens || 0
  };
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
