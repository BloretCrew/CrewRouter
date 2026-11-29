'use strict';

// 网关实现：proxyAnthropic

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
const { createStreamScrubber } = require('../../utils/inject-prompt-stream');
const { createRequestLifecycle, combineAbortSignals, waitForResponseDrain } = require('../../utils/request-lifecycle');
const wireShapes = require('../../protocol/wire-shapes');
const {
  USAGE_METRIC_COLUMNS,
  getRequestMetrics,
  markActiveFirstByte,
  markActiveToken,
  usageMetricPlaceholders,
  usageMetricValues,
  forwardUpstreamHeaders,
} = require('../../utils/request-metrics');
const { cleanBaseUrl, upstreamUrl } = require('../../utils/url-validator');

const { buildUpstreamHeaders } = require('./auth');
const { addFourthCacheBreakpoint, affinityKeyForRequest } = require('./cache-control');
const { safeParseJson } = require('./errors');
const { convertOpenAIContentToAnthropic, normalizeMessageRole } = require('./formats-messages');
const { MAX_UPSTREAM_ATTEMPTS, UPSTREAM_STREAM_TIMEOUT, UPSTREAM_TIMEOUT, fetchWithProxyRetry, forwardUpstreamRetryAfter, readUpstreamErrorBody, respondProxyError } = require('./upstream');

// 转发到上游 Anthropic 格式
async function proxyAnthropic(provider, model, body, stream, res, req, options = {}) {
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

  // 代理池支持：获取代理 agent 和重试次数
  const proxyInfo = await proxyPool.getProxyAgent(provider, affinityKeyForRequest(req, req.body));
  const proxyList = await proxyPool.getProxies(provider);
  const maxRetries = Math.min(MAX_UPSTREAM_ATTEMPTS, Math.max(proxyList.length || 1, 1));
  let currentProxyInfo = proxyInfo;


  // 将 OpenAI 格式的 messages 转换为 Anthropic 格式
  // 支持: system/developer、tool_calls、tool 结果、image_url 多模态
  const systemParts = [];
  const nonSystemMessages = [];
  for (const m of (body.messages || [])) {
    const role = normalizeMessageRole(m.role);
    if (role === 'system') {
      if (typeof m.content === 'string') systemParts.push({ type: 'text', text: m.content });
      else if (Array.isArray(m.content)) {
        systemParts.push(...m.content.filter(b => b.type === 'text').map(b => ({ ...b })));
      }
    } else {
      nonSystemMessages.push({ ...m, role });
    }
  }

  const upstreamBody = {
    model: model,
    max_tokens: body.max_tokens ?? body.max_completion_tokens ?? 4096,
    messages: [],
    stream: !!stream
  };

  for (const m of nonSystemMessages) {
    if (m.role === 'tool') {
      // OpenAI tool 消息 → Anthropic tool_result content 块
      const toolContent = convertOpenAIContentToAnthropic(m.content) || '';
      upstreamBody.messages.push({
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: m.tool_call_id,
          content: toolContent
        }]
      });
    } else if (m.role === 'assistant' && m.tool_calls) {
      // OpenAI assistant 携带 tool_calls → Anthropic tool_use content 块
      const content = [];
      if (m.content) {
        const textContent = convertOpenAIContentToAnthropic(m.content);
        if (typeof textContent === 'string' && textContent) {
          content.push({ type: 'text', text: textContent });
        } else if (Array.isArray(textContent)) {
          content.push(...textContent);
        }
      }
      for (const tc of (m.tool_calls || [])) {
        content.push({
          type: 'tool_use',
          id: tc.id,
          name: tc.function?.name || '',
          input: typeof tc.function?.arguments === 'string'
            ? safeParseJson(tc.function.arguments, {})
            : (tc.function?.arguments || {})
        });
      }
      upstreamBody.messages.push({ role: m.role, content });
    } else {
      // 普通消息（含多模态 image_url → Anthropic image）
      upstreamBody.messages.push({
        role: m.role,
        content: convertOpenAIContentToAnthropic(m.content)
      });
    }
  }

  // 注入提示词：放入 Anthropic 首条 user 消息前的 contextual meta user
  if (req.apiUser?.injectPrompt) {
    anthropicAppend(upstreamBody.messages, req.apiUser.injectPrompt);
  }

  if (systemParts.length > 0) {
    upstreamBody.system = systemParts.length === 1 && systemParts[0].cache_control === undefined ? systemParts[0].text : systemParts;
  }

  if (body.temperature !== undefined) upstreamBody.temperature = body.temperature;
  if (body.top_p !== undefined) upstreamBody.top_p = body.top_p;
  if (body.stop) upstreamBody.stop_sequences = Array.isArray(body.stop) ? body.stop : [body.stop];
  if (body.speed) upstreamBody.speed = body.speed;

  if (body.tools) {
    upstreamBody.tools = body.tools.map(t => ({
      name: t.function?.name || t.name,
      description: t.function?.description || t.description,
      input_schema: t.function?.parameters || t.input_schema || { type: 'object', properties: {} },
      ...((t.cache_control ?? t.function?.cache_control) !== undefined ? { cache_control: t.cache_control ?? t.function?.cache_control } : {})
    }));
  }
  addFourthCacheBreakpoint(upstreamBody);
  if (body.tool_choice) {
    if (body.tool_choice === 'auto') upstreamBody.tool_choice = { type: 'auto' };
    else if (body.tool_choice === 'required') upstreamBody.tool_choice = { type: 'any' };
    else if (body.tool_choice === 'none') upstreamBody.tool_choice = { type: 'none' };
    else if (body.tool_choice?.type === 'function') upstreamBody.tool_choice = { type: 'tool', name: body.tool_choice.function?.name };
    else upstreamBody.tool_choice = body.tool_choice;
  }

  const msgCount = body.messages?.length || 0;
  Logger.info(`[proxyAnthropic] 请求: provider=${provider.id}(${provider.name}), url=${url}, model=${model}, stream=${!!stream}, messages=${msgCount}, max_tokens=${body.max_tokens ?? '-'}, temperature=${body.temperature ?? '-'}, proxy=${currentProxyInfo?.proxyUrl || 'none'}`);
  const startTime = Date.now();
  const attempt = getRequestMetrics(req).beginAttempt({
    stream: !!stream, model, providerId: provider.id, format: 'anthropic',
    serviceTier: body.service_tier || (body.speed === 'fast' ? 'fast' : null)
  });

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
      'proxyAnthropic',
      { requestContext: req._upstreamAttemptContext, model, requestType: 'proxyAnthropic', affinityKey: affinityKeyForRequest(req, req.body) }
    );
    currentProxyInfo = finalProxyInfo;

    if (!response.ok) {
      forwardUpstreamRetryAfter(res, response.status, response);
      const errText = await response.text();
      const latency = Date.now() - startTime;
      Logger.error(`[proxyAnthropic] 上游响应错误: provider=${provider.id}(${provider.name}), url=${url}, status=${response.status}, latency=${latency}ms, body=${errText.substring(0, 500)}`);
      let errBody;
      try { errBody = JSON.parse(errText); } catch { errBody = errText; }
      const { toOpenAIError } = require('../../utils/error-mapper');
      return respondProxyError(res, response.status, toOpenAIError(errBody, response.status), { suppressErrorResponse });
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

    Logger.stream(`[proxyAnthropic] SSE 头已发送, 开始流式传输: provider=${provider.id}(${provider.name}), model=${model}, url=${url}`);

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let totalContent = '';
    let anthropicUsage = { input_tokens: 0 };
    let completionTokens = 0;
    let currentBlockType = null;
    // Tool use state: track blocks and accumulate partial_json
    const toolUseBlocks = [];
    let currentToolIndex = -1;
    const streamChunkId = 'chatcmpl-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    const streamCreated = Math.floor(Date.now() / 1000);
    let chunkCount = 0;
    let sseLineCount = 0;
    let jsonParseErrors = 0;
    let firstChunkTime = null;
    let clientDisconnected = false;
    let backpressureCount = 0;
    let gotDone = false;
    let roleEmitted = false;
    let streamFinishReason = 'stop'; // OpenAI finish_reason
    let rawStopReason = null;
    let hasToolCalls = false;
    const streamScrubber = createStreamScrubber(req.apiUser?.injectPrompt);

    // 检测客户端断开连接
    res.once('close', () => {
      clientDisconnected = true;
      Logger.stream(`[proxyAnthropic] 客户端断开连接: provider=${provider.id}, model=${model}, 已接收 ${chunkCount} 个chunk, ${sseLineCount} 行SSE`);
    });

    // 背压处理
    const writeWithDrain = (data) => {
      if (clientDisconnected || res.destroyed || res.writableEnded) return false;
      const ok = res.write(data);
      if (!ok) {
        backpressureCount++;
        if (backpressureCount <= 3 || backpressureCount % 10 === 0) {
          Logger.warn(`[proxyAnthropic] 背压等待drain: provider=${provider.id}, model=${model}, 累计=${backpressureCount}次`);
        }
      }
      return ok;
    };

    const waitForDrain = () => waitForResponseDrain(res, req._requestLifecycle?.signal);

    // 标准 OpenAI 流式：首包携带 role: assistant
    const ensureRoleEmitted = async () => {
      if (roleEmitted || clientDisconnected) return;
      roleEmitted = true;
      const roleChunk = JSON.stringify({
        id: streamChunkId,
        object: 'chat.completion.chunk',
        created: streamCreated,
        model: model,
        choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }]
      });
      const ok = writeWithDrain(`data: ${roleChunk}\n\n`);
      if (!ok) await waitForDrain();
    };

    const emitOpenAIChunk = async (delta, finishReason = null) => {
      if (delta && (delta.content || delta.reasoning_content || (Array.isArray(delta.tool_calls) && delta.tool_calls.length))) {
        attempt.markToken(delta.content ? 'content' : (delta.reasoning_content ? 'reasoning' : 'tool'));
      }
      await ensureRoleEmitted();
      let payload = {
        id: streamChunkId,
        object: 'chat.completion.chunk',
        created: streamCreated,
        model: model,
        choices: [{ index: 0, delta, finish_reason: finishReason }]
      };
      // 插件 gateway:responseChunk 钩子：改写/丢弃输出增量
      let payloadText = JSON.stringify(payload);
      if (pluginHooks.hasSubscribers('gateway:responseChunk') && delta?.content) {
        const out = await pluginHooks.maybeRewriteChunk(delta.content, { model, requestType: 'proxyAnthropic', affinityKey: affinityKeyForRequest(req, req.body) });
        if (out === null) return;
        if (typeof out === 'string' && out !== delta.content) {
          payload = { ...payload, choices: [{ index: 0, delta: { ...delta, content: out }, finish_reason: finishReason }] };
          payloadText = JSON.stringify(payload);
        }
      }
      const ok = writeWithDrain(`data: ${payloadText}\n\n`);
      if (!ok) await waitForDrain();
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (clientDisconnected) {
          Logger.stream(`[proxyAnthropic] 客户端已断开, 停止读取上游: provider=${provider.id}, model=${model}`);
          break;
        }

        if (!firstChunkTime) {
          firstChunkTime = Date.now();
          attempt.markFirstByte();
          Logger.stream(`[proxyAnthropic] 收到首个上游chunk: 等待耗时=${firstChunkTime - startTime}ms, chunk大小=${value.length}bytes`);
        }
        chunkCount++;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          if (line.startsWith('data: ')) {
            sseLineCount++;
            const data = line.slice(6).trim();
            try {
              const parsed = JSON.parse(data);
              // 思考签名只在 Anthropic 协议内有意义，OpenAI/Responses 形状无法承载；
              // 丢弃签名与 redacted_thinking，但继续转发 thinking 明文，不能因此中断整个流。
              if (parsed.error || parsed.type === 'error') {
                const failure = new Error('Upstream stream reported an error');
                failure.code = 'upstream_stream_error';
                throw failure;
              }
              if (parsed.type === 'content_block_start') {
                currentBlockType = parsed.content_block?.type || null;
                Logger.stream(`[proxyAnthropic] content_block_start: type=${currentBlockType}, index=${parsed.index}`);
                if (currentBlockType === 'tool_use' && parsed.content_block?.name) {
                  currentToolIndex = toolUseBlocks.length;
                  hasToolCalls = true;
                  toolUseBlocks.push({
                    id: parsed.content_block.id,
                    name: parsed.content_block.name,
                    arguments: ''
                  });
                  // OpenAI 风格：先发 id/name/type，arguments 为空，后续增量。name 为空时不发，避免客户端拒收。
                  await emitOpenAIChunk({
                    tool_calls: [{
                      index: currentToolIndex,
                      id: parsed.content_block.id,
                      type: 'function',
                      function: { name: parsed.content_block.name, arguments: '' }
                    }]
                  });
                } else if (currentBlockType === 'tool_use') {
                  currentToolIndex = -1;
                }
              } else if (parsed.type === 'content_block_delta') {
                if (currentBlockType === 'thinking' && parsed.delta?.thinking) {
                  await emitOpenAIChunk({ reasoning_content: parsed.delta.thinking });
                } else if (currentBlockType === 'text' && parsed.delta?.text) {
                  const chunk = streamScrubber.feed(parsed.delta.text);
                  totalContent += chunk;
                  if (chunk) await emitOpenAIChunk({ content: chunk });
                } else if (currentBlockType === 'tool_use' && (parsed.delta?.type === 'input_json_delta' || parsed.delta?.partial_json != null)) {
                  // 增量工具参数（OpenAI tool_calls 流式标准）
                  const partial = parsed.delta.partial_json || '';
                  if (currentToolIndex >= 0 && toolUseBlocks[currentToolIndex]) {
                    toolUseBlocks[currentToolIndex].arguments += partial;
                  }
                  if (partial) {
                    await emitOpenAIChunk({
                      tool_calls: [{
                        index: currentToolIndex,
                        function: { arguments: partial }
                      }]
                    });
                  }
                }
              } else if (parsed.type === 'content_block_stop') {
                if (currentBlockType === 'tool_use' && currentToolIndex >= 0) {
                  const tool = toolUseBlocks[currentToolIndex];
                  Logger.stream(`[proxyAnthropic] tool_use block完成: name=${tool.name}, id=${tool.id}, arguments长度=${tool.arguments.length}`);
                }
                currentBlockType = null;
              } else if (parsed.type === 'message_start' && parsed.message?.usage) {
                anthropicUsage = parsed.message.usage;
              } else if (parsed.type === 'message_delta') {
                if (parsed.usage) {
                  completionTokens = parsed.usage.output_tokens || 0;
                }
                if (parsed.delta?.stop_reason) rawStopReason = parsed.delta.stop_reason;
              } else if (parsed.type === 'message_stop') {
                Logger.stream(`[proxyAnthropic] 收到上游 message_stop 事件`);
                gotDone = true;
              }
              // Ignore ping, signature_delta, and other event types
            } catch (e) {
              if (e?.name !== 'SyntaxError') throw e;
          jsonParseErrors++;
              Logger.warn(`[proxyAnthropic] JSON解析失败: data=${data.substring(0, 200)}, error=${e.message}`);
            }
          }
        }
      }

      // Process any residual data left in the buffer
      if (buffer.trim() && !clientDisconnected) {
        Logger.stream(`[proxyAnthropic] 处理残余缓冲区: ${buffer.length} bytes`);
        const lines = buffer.split('\n');
        for (const line of lines) {
          if (line.startsWith('data: ')) {
            sseLineCount++;
            const data = line.slice(6).trim();
            try {
              const parsed = JSON.parse(data);
              // 思考签名只在 Anthropic 协议内有意义，OpenAI/Responses 形状无法承载；
              // 丢弃签名与 redacted_thinking，但继续转发 thinking 明文，不能因此中断整个流。
              if (parsed.error || parsed.type === 'error') {
                const failure = new Error('Upstream stream reported an error');
                failure.code = 'upstream_stream_error';
                throw failure;
              }
              if (parsed.type === 'message_delta') {
                if (parsed.usage) completionTokens = parsed.usage.output_tokens || 0;
                if (parsed.delta?.stop_reason) rawStopReason = parsed.delta.stop_reason;
              } else if (parsed.type === 'message_stop') {
                gotDone = true;
              }
            } catch (e) {
              if (e?.name !== 'SyntaxError') throw e;
          jsonParseErrors++;
              Logger.warn(`[proxyAnthropic] 残余缓冲区JSON解析失败: data=${data.substring(0, 200)}, error=${e.message}`);
            }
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
        Logger.error(`[proxyAnthropic] 流式超时 (${UPSTREAM_STREAM_TIMEOUT}ms): url=${url}, model=${model}, 已接收 ${chunkCount} chunks`);
      } else if (clientDisconnected) {
        Logger.warn(`[proxyAnthropic] 上游读取中断(客户端已断开): url=${url}, model=${model}, error=${err.message}`);
      } else {
        Logger.error(`[proxyAnthropic] 流式读取错误: url=${url}, model=${model}, error=${err.message}, chunkCount=${chunkCount}`);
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
    // Build a synthetic usage object for normalizeUsageTokens (Anthropic format)
    const syntheticUsage = {
      input_tokens: anthropicUsage.input_tokens || 0,
      output_tokens: completionTokens,
      cache_read_input_tokens: anthropicUsage.cache_read_input_tokens || 0,
      cache_creation_input_tokens: anthropicUsage.cache_creation_input_tokens || 0
    };
    const normalized = normalizeUsageTokens(syntheticUsage, 'anthropic');

    streamFinishReason = wireShapes.chatFinishReason(null, rawStopReason, hasToolCalls);
    // 流式签名：仅在有正文且非纯 tool 时追加 content
    if (gotDone && !clientDisconnected) {
      try {
        await finalizeStreamSignature(req, { model, normalized, providerName: provider.name, provider }, {
          format: 'openai',
          requestBody: body,
          hasTextContent: totalContent.length > 0,
          hasToolCalls,
          finishReason: streamFinishReason,
          emitText: text => emitOpenAIChunk({ content: text })
        });
      } catch (e) {
        Logger.warn(`[proxyAnthropic] 签名生成失败: ${e.message}`);
      }

      // 标准 OpenAI 流式：结束 chunk 带 finish_reason，并附带 usage（若有）
      const finishPayload = {
        id: streamChunkId,
        object: 'chat.completion.chunk',
        created: streamCreated,
        model: model,
        choices: [{ index: 0, delta: {}, finish_reason: streamFinishReason }],
        usage: wireShapes.chatUsage(syntheticUsage)
      };
      const ok = writeWithDrain(`data: ${JSON.stringify(finishPayload)}\n\n`);
      if (!ok) await waitForDrain();
      writeWithDrain('data: [DONE]\n\n');
    }

    res.end();
    Logger.stream(`[proxyAnthropic] 流式传输统计: chunkCount=${chunkCount}, sseLineCount=${sseLineCount}, jsonParseErrors=${jsonParseErrors}, contentLength=${totalContent.length}, finish_reason=${streamFinishReason}, 首chunk耗时=${firstChunkTime ? firstChunkTime - startTime : '-'}ms, 客户端断开=${clientDisconnected}, toolUseBlocks=${toolUseBlocks.length}, 背压次数=${backpressureCount}`);
    const cacheHitRate = normalized.promptTokens > 0 ? (normalized.cachedTokens / normalized.promptTokens * 100).toFixed(1) : 0;
    Logger.info(`[proxyAnthropic] 流式完成: provider=${provider.id}(${provider.name}), model=${model}, latency=${latency}ms, prompt_tokens=${normalized.promptTokens || 0}, completion_tokens=${normalized.completionTokens || 0}, cached_tokens=${normalized.cachedTokens || 0}, cache_hit_rate=${cacheHitRate}%`);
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
      'proxyAnthropic',
      { requestContext: req._upstreamAttemptContext, model, requestType: 'proxyAnthropic', affinityKey: affinityKeyForRequest(req, req.body) }
    );
    currentProxyInfo = finalProxyInfo;

    const latency = Date.now() - startTime;

    if (!response.ok) {
      forwardUpstreamRetryAfter(res, response.status, response);
      const data = await readUpstreamErrorBody(response);
      Logger.error(`[proxyAnthropic] 上游响应错误: provider=${provider.id}(${provider.name}), url=${url}, status=${response.status}, latency=${latency}ms, body=${JSON.stringify(data).substring(0, 500)}`);
      const { toOpenAIError } = require('../../utils/error-mapper');
      return respondProxyError(res, response.status, toOpenAIError(data, response.status), { suppressErrorResponse });
    }

    const data = await response.json();

    // 插件 gateway:upstreamResponse 钩子：改写上游返回的响应体（Anthropic 原始格式）
    let hookData = data;
    if (pluginHooks.hasSubscribers('gateway:upstreamResponse')) {
      const out = await pluginHooks.apply('gateway:upstreamResponse', { status: response.status, body: data }, {
        provider: { id: provider.id, name: provider.name },
        model,
        requestType: 'proxyAnthropic',
      });
      if (out?.body !== undefined && out.body !== null) hookData = out.body;
    }

    // 标记代理成功
    if (currentProxyInfo?.proxyId) {
      proxyPool.markProxySuccess(provider.id, currentProxyInfo.proxyId, latency);
    }

    // 将 Anthropic 响应转换为 OpenAI 格式返回
    // 遍历所有 content blocks，支持 text / tool_use / thinking → reasoning_content
    const contentBlocks = hookData.content || [];
    let textContent = '';
    let reasoningContent = '';
    const toolCalls = [];

    for (const block of contentBlocks) {
      if (block.type === 'text') {
        textContent += block.text || '';
      } else if (block.type === 'tool_use' && block.name) {
        const truncated = hookData.stop_reason === 'max_tokens';
        const args = typeof block.input === 'string'
          ? wireShapes.terminalToolArguments(block.input, truncated)
          : JSON.stringify(block.input || {});
        toolCalls.push({
          id: block.id,
          type: 'function',
          function: {
            name: block.name,
            arguments: args
          }
        });
      } else if (block.type === 'thinking' && block.thinking) {
        reasoningContent += block.thinking;
      }
      // redacted_thinking 无可用明文，跳过
    }

    const finishReason = wireShapes.chatFinishReason(null, hookData.stop_reason, toolCalls.length > 0);

    const message = { role: 'assistant' };
    if (toolCalls.length > 0) {
      message.tool_calls = toolCalls;
      // OpenAI 惯例：有 tool_calls 时 content 可为 null，但若有正文仍保留
      message.content = textContent || null;
    } else {
      message.content = textContent || '';
    }
    if (reasoningContent) {
      message.reasoning_content = reasoningContent;
    }

    const normalizedUsage = normalizeUsageTokens(hookData.usage, 'anthropic');
    const openaiResponse = {
      id: hookData.id || 'chatcmpl-' + Date.now(),
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: model,
      choices: [{ index: 0, message, finish_reason: finishReason }],
      usage: wireShapes.chatUsage(hookData.usage)
    };

    const normalized = normalizedUsage;

    // 插件 gateway:finalResponse 钩子：追加自定义响应头
    await pluginHooks.applyFinalResponseHeaders(res, { provider: { id: provider.id }, model, requestType: 'proxyAnthropic' });
    // 注入提示词回显净化：模型复述 system 注入块时，返回前剥离（仅启用注入的请求）
    if (req.apiUser?.injectPrompt) {
      scrubOpenAiChatCompletion(openaiResponse, req.apiUser.injectPrompt);
    }
    const recordedContent = openaiResponse.choices[0].message.content;
    forwardUpstreamHeaders(res, response.headers);
    try {
      await finalizeJsonSignature(req, res, 'openai', openaiResponse, {
        model, normalized, providerName: provider.name, provider
      });
    } catch (e) {
      Logger.warn(`[proxyAnthropic] 非流式签名生成失败: ${e.message}`);
    }
    res.json(openaiResponse);
    const cacheHitRate = normalized.promptTokens > 0 ? (normalized.cachedTokens / normalized.promptTokens * 100).toFixed(1) : 0;
    Logger.info(`[proxyAnthropic] 非流式完成: provider=${provider.id}(${provider.name}), model=${model}, latency=${latency}ms, prompt_tokens=${normalized.promptTokens || 0}, completion_tokens=${normalized.completionTokens || 0}, cached_tokens=${normalized.cachedTokens || 0}, cache_hit_rate=${cacheHitRate}%`);
    const metricsSnapshot = attempt.finish({
      promptTokens: normalized.promptTokens,
      completionTokens: normalized.completionTokens,
      completed: true
    });
    return { ...normalized, content: recordedContent, metrics: metricsSnapshot };
  }
}

module.exports = {
  proxyAnthropic,
};
